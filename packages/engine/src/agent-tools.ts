/**
 * Shared agent tool factory functions.
 *
 * Extracted from TaskExecutor so they can be reused by other subsystems
 * (e.g., HeartbeatMonitor execution) without pulling in the full executor.
 *
 * The parameter schemas are canonical here — executor.ts imports and reuses them.
 */

import { appendFile, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import * as fusionCore from "@fusion/core";
import type { Agent, AgentState, AgentCapability, AgentUpdateInput, AgentLogEntry, AgentLogLane, Artifact, ArtifactCreateInput, ArtifactWithTask, Task, TaskDocument, TaskDocumentCreateInput, TaskStore, RunMutationContext, MessageStore, Message, SourceType, Settings, ResearchRun, ResearchRunStatus, TaskCreateInput, ReflectionStore, ApprovalRequestStore, ProjectSettings, ChatStore, WorkflowSettingDefinition, GoalStatus, WorkflowIrNode, IdeationCandidate, MissionWithHierarchy, DbTransaction, WorkflowIr, WorkflowSelection, WorkflowSelectionCache, WorkflowSelectionReadTally, WorkflowDefinitionReadTally } from "@fusion/core";
import { listTraits, isBuiltinWorkflowId, isTaskNotFoundError, renderTaskCommentSection, renderTaskGateEvidenceSection, AgentStore, agentConfigActorForAgentTool, validateColumnAgentBindings, ColumnAgentBindingError, stripApprovalBypassFlags, WorkflowSettingRejectionError, resolveEffectiveSettingsById, resolveWorkflowIrById, findOrphanedSettingValues, BUILTIN_WORKFLOW_SETTINGS, MAX_TASK_LIST_TEXT_CHARS, TASK_BOARD_READ_CAVEAT, applyTaskListNarrowing, type TaskListNarrowingResult, formatCurrentTaskLine, normalizeWorkflowIcon, parseWorkflowIr, WorkflowIrError, assertColumnTraitsValid, ColumnTraitValidationError, formatAgentTimestamp, formatAgentDiagnosticLines, withAgentPendingApprovalCounts, isArchiveMemoryFileName, applySpecCreatedHeader, applyQueueBoostAsAgent, resolveTaskQueueStanding, resolveEffectiveQueueBoost, type QueueBoostAttemptResult, type QueueBoostRefusalReason, type QueueStandingRankResult, type TaskQueueStanding, readWipAdmissionStallEpisode, wipAdmissionStallAgeMs, formatWipAdmissionStallWait, readHoldReleaseStarvationEpisode, holdReleaseStarvationAgeMs, readPlanAdmissionStallEpisode, liveWithheldAdmissionEpisode, resolvePreMergeGateForTask, deriveRequiredPreMergeStepIds, getTaskMergeBlocker, isTaskParkedAgainstRediscovery, type ResolvedPreMergeGate, formatAgentLaneStateLine, classifyAgentLaneState } from "@fusion/core";
/*
FNXC:StallFactsToolRead 2026-12-18-09:25 (RUFU-1205): the read authorities the stall-facts projection
consumes. Every one is an existing owner of the fact it supplies - the safe capacity wrapper is the only
legal call form (the call-site ratchet refuses the raw compute in production callers), the lane-leg and
delivery classifiers are the same ones the vanished-work and workspace lanes measure with, and the
integration-branch resolver is the merge door's own ladder. The tool re-derives none of them.
*/
import { safeComputeDeferralCapacityGateFacts } from "./workflows/capacity-gate-facts.js";
import { measureAheadCommitCount } from "./worktree/worktree-backend.js";
import { probeBranchPresence } from "./merge/branch-presence-probe.js";
import { createUnmergedCommitProbe } from "./notification/vanished-task-detection.js";
import { assessLaneLegs, describeLaneLegRefusal } from "./worktree/lane-legs.js";
import { resolveIntegrationBranchSync } from "./merge/integration-branch.js";
import type { AgentApprovalCountStore } from "@fusion/core";
import { promoteHeldTask } from "./execution/hold-release.js";
/*
FNXC:HeartbeatReviewVerdict 2026-11-12-20:36 (RUFU-531): the heartbeat reviewer lane's verdict seam.
The tool body below owns schema-shaped refusals only; candidacy, content proof, and persistence live there.
*/
import { HEARTBEAT_REVIEW_VERDICTS, recordHeartbeatReviewVerdict, type HeartbeatReviewVerdict } from "./review/record-review-verdict.js";
import { emitBoundedRunAudit } from "./util/emit-bounded-run-audit.js";
import { STORE_RETRY_GUIDANCE, dependencyDomainRefusal, dependencyRefusalResult, recordDependencyRefusal, stepLifecycleNoopResult, storeErrorResult, storeWriteFailure } from "./tool-store-errors.js";
import { computeCrossParentDiagnosticClaim, computeCrossParentDiagnosticClaimId, computeParentIntentClaimId, DASHBOARD_USER_ID, dailyMemoryPath, DEFAULT_MEMORY_GET_LINES, describeMemoryProjectLaneVerdict, ensureOpenClawMemoryFiles, evaluateImplementationTaskBind, extractAgentProvisioningRequest, findSameAgentDuplicates, formatMemoryWindowNotice, getMemoryBackendCapabilities, getProjectMemory, isEphemeralAgent, MAX_MEMORY_GET_LINES, memoryLongTermPath, normalizeMessageParticipant, reconcileDeterministicDuplicate, resolveAgentProvisioningPolicy, resolveMemoryBackend, resolveMemorySearchTopic, resolveResearchSettings, resolveTaskGithubTracking, runDeterministicDuplicateGuard, scheduleQmdProjectMemoryRefresh, searchProjectMemory, searchProjectMemoryWikiPages, formatStashWikiRecallBlock, shouldSkipBackgroundQmdRefresh, stashPageOrderNote, type MemoryProjectLaneVerdict, type StashWikiRecallResult, type StashSecretsReader, AgentTextCharsetError, assertAgentTextAllowed, describeCreateTaskTitleRejection, isDuplicatedPromptSectionError, isPromptDocumentUnpublishableError, isPromptShrinkRejectedError, PLAN_PREMISES_BULLETS_ONLY_RULE, largestPriorPromptBytes, MEMORY_SNIPPET_STRIDE_LINES, MEMORY_SNIPPET_WINDOW_LINES, countMemoryTermMatches, deriveMemoryQueryTerms, dropLineOverlappingMemoryHits, hasProjectMemoryContent, MemoryBackendError, resolveMemoryWindow, clampMemoryExcerpt } from "@fusion/core";
import { scheduleStashMemoryFileIndexRefresh } from "./memory/stash-file-index-refresh.js";
import { formatLongTermMemoryAppendReport, formatMemorySize, measureLongTermMemory, evaluateLongTermMemoryWrite, formatLongTermMemoryWriteRefusal, type LongTermMemoryScope, type LongTermMemoryWriteDecision } from "./memory/memory-budget.js";
/*
FNXC:MemoryInlineClamp 2026-11-21-06:49 (RUFU-824): this module previously kept its own private
`MAX_MEMORY_LENGTH = 50_000` for the identity-tool refusal, separate from the injection clamp in
`./agents/agent-instructions.ts`. Both numbers describe the same contract (the largest inline `memory`
value an agent may hold), so they now share the dependency-free leaf `./agents/memory-limits.ts`.
Importing the LEAF rather than `agent-instructions.js` is deliberate: that module imports
`readAgentMemoryWorkspaceLongTerm` from this file, so a direct import back would create a cycle.
*/
import { MAX_MEMORY_LENGTH } from "./agents/memory-limits.js";
import { ResearchOrchestrator } from "./research/research-orchestrator.js";
import { ResearchProviderRegistry } from "./research/provider-registry.js";
import { ResearchStepRunner } from "./research/research-step-runner.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "@earendil-works/pi-ai";
import type { AgentReflectionService } from "./agents/agent-reflection.js";
import { createLogger } from "./logger.js";
// FNXC:PlanArtifactPersistence 2026-07-26-03:55: PROMPT.md is filesystem-only; mirror plan writes into the DB.
import { mirrorPlanToProjectDb } from "./plan-artifact-writeback.js";
// FNXC:PlanPremiseGrammar 2026-11-24-02:29 (RUFU-1151): the premise-grammar verdict is one detector
// shared with `TriageProcessor.validateGeneratedPrompt`, imported from the detector module directly (not
// the barrel) so this tool's import graph stays free of the fs-reading sibling detector.
import { detectUnparseablePlanPremises, type PlanPremiseGrammarFinding } from "./spec-validation/plan-premise-grammar.js";
/*
FNXC:PromptWriteStaging 2026-11-30-07:40 (RUFU-1067):
`commit`'s drift check and the planning lane's spec-change test must be the SAME function, so the staged
channel imports the one normalization from the healing module rather than carrying a second `sha256` — the
RUFU-485 rule that a fingerprint two lanes compute differently is a lane that disagrees about whether the
input changed.
*/
import { computeSpecFingerprint } from "./healing/deterministic-spec-rejection.js";
import { runPlatformDefectHandoff } from "./util/platform-handoff-resolver.js";
import { fetchWebContent, WebFetchError } from "./util/web-fetch.js";
import type { RunAuditor } from "./util/run-audit.js";
/*
FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
The closure park reports through the same synthetic-run id family as the executor's external-block
freeze, so one query over `task:external-block-parked` finds a frozen card whichever lane froze it.
*/
import { generateSyntheticRunId } from "./util/run-audit.js";
import { guardBoundWriteTarget, isBlankSuppliedTargetId, resolveWriteTarget, writeTargetErrorResult } from "./task-write-target.js";
import { resolveHeartbeatWriteTarget } from "./agents/heartbeat-task-write-target-guard.js";
import { computeApprovalDedupeKey } from "./agents/agent-action-gate.js";
import { MessageDeliveryAutoRecoveryHandler } from "./auto-recovery-handlers/message-delivery.js";
import { emitGoalRetrievalAudit } from "./goals/goal-anchoring-audit.js";
import { recordRetry } from "./errors/retry-burned-logger.js";
import {
  DEPENDENCY_INSTALL_COMMAND_TIMEOUT_MS,
  recordPlannerDependencyResolution,
  type DependencyCommandResult,
  type DependencyCommandRunner,
} from "./worktree/worktree-dependency-install.js";
import { validateCodeNodeSources } from "./execution/code-node-runner.js";
import { resolveFeatureRepairTargets } from "./missions/mission-feature-sync.js";
import { reconcileMissionState } from "./missions/mission-state-reconcile.js";

// ── Tool parameter schemas (canonical definitions) ────────────────────────


/*
FNXC:MissionAdmission 2026-09-20-05:15:
Task creation and delegation may omit mission_lineage on every surface, including autonomous no-task heartbeats. This keeps ordinary intake independent of mission planning while still validating and persisting any lineage the caller explicitly supplies.
*/
const missionLineageParams = Type.Object(
  {
    mission_id: Type.String({ description: "Approved mission ID for this implementation task" }),
    slice_id: Type.String({ description: "Approved slice ID under the mission" }),
    feature_id: Type.String({ description: "Approved feature ID under the slice" }),
  },
  {
    description:
      "Optional approved Feature → Slice → Mission linkage. Omit for ordinary intake on any surface. " +
      "When omitted on a follow-up, it may inherit from a mission-linked parent task. When supplied, " +
      "the full active chain is validated.",
  },
);

/*
FNXC:TaskTitleHygiene 2026-09-26-02:28 (RUFU-295):
Every task-creation surface takes an optional explicit `title`. Before it, an agent that knew exactly what
a card should be called had no way to say so: the label came from the first prose line of `description`, so
a description opening on a markdown heading titled the card with the heading text. Omitted, the shared
sentence-first derivation still fills the label, so the parameter is additive on every surface.
*/
export const taskCreateParams = Type.Object({
  title: Type.Optional(Type.String({
    description: "Short card label (e.g. 'Fix lockfile drift in plugin workspaces'). Omitted, the label is derived from the first sentence of description.",
  })),
  description: Type.String({ description: "What needs to be done" }),
  dependencies: Type.Optional(
    Type.Array(Type.String(), { description: "Task IDs this new task depends on (e.g. [\"KB-001\"])" }),
  ),
  /* FNXC:TaskQueueOrder 2026-09-17-12:07: FN-509 removed the `priority` parameter. Tasks run in
     arrival order; an operator raises one explicitly with Boost on the card. */
  workflow_id: Type.Optional(
    Type.String({
      description:
        "Workflow ID to select for the new task (e.g. 'WF-003' or 'builtin:coding'). " +
        "Omit to inherit the project default workflow. Use fn_workflow_list to discover valid IDs.",
    }),
  ),
  mission_lineage: Type.Optional(missionLineageParams),
  /*
  FNXC:PlatformHandoff 2026-12-10-16:51 (RUFU-227):
  The platform-defect creation trigger. When the defect being filed is in Fusion ITSELF and the
  operator configured the global `platformProjectId` setting, this flag performs the copy into
  the platform project inside the SAME creation operation (through the single RUFU-203 handoff
  machinery) and parks the local card — it is never a later manual step. Empty setting means
  today's behaviour exactly: the flag only acts when a platform project is configured, and it
  takes NO project id — the destination comes only from the operator's setting (no privilege
  widening). Every unreachable case refuses with a named code and never reports success.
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

/*
FNXC:CrossCardWriteAuth 2026-09-23-22:56:
RUFU-281: a write tool that can legitimately target another card must DECLARE that target — the schema
is the advertisement of the capability, and an undeclared `task_id` is exactly the value the runtime
forwards and the handler used to drop (measured: `fn_task_log` with `task_id:"RUFU-275"` returned success
and wrote to the session-bound card). Tools whose write must stay on the bound card deliberately do NOT
declare this field; they read the undeclared argument and refuse it. See task-write-target.ts.
*/
export const crossCardWriteTargetParam = Type.Optional(Type.String({
  description:
    "Write to this card instead of the one this session is bound to. Omit to write to the bound card. "
    + "An id that cannot name a card (a path separator, `..`, an absolute path, an over-length value) is refused and nothing is written.",
}));

export const taskLogParams = Type.Object({
  message: Type.String({ description: "What happened" }),
  outcome: Type.Optional(Type.String({ description: "Result or consequence (optional)" })),
  task_id: crossCardWriteTargetParam,
});

const agentLogTypeParams = Type.Union([
  Type.Literal("text"),
  Type.Literal("status"),
  Type.Literal("tool"),
  Type.Literal("thinking"),
  Type.Literal("tool_result"),
  Type.Literal("tool_error"),
], { description: "Only return entries of this agent-log type." });

const agentLogDetailModeParams = Type.Union([
  Type.Literal("preview"),
  Type.Literal("full"),
], {
  description: "Tool-detail mode. Preview (default) bounds each detail row; full lifts that row preview while the whole response remains bounded.",
});

/**
 * Optional lane filter for `fn_task_logs_read`.
 *
 * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
 * The filter is expressed as an EXCLUSION, not a selection, and it defaults to omitting nothing. A caller
 * diagnosing heartbeat contamination has to be able to SEE the poll rows, so the default read shows every lane
 * and labels each row with its own; a caller that wants the card's own activity says `exclude_lane: "heartbeat"`.
 * Excluding one named lane is also exactly what the store read op can honour inside the bounded window
 * (`excludeLane`), which is where it must happen: filtering rows after the page is returned would break the
 * `total`/offset contract the same read advertises.
 */
const agentLogLaneParams = Type.Union([
  Type.Literal("executor"),
  Type.Literal("triage"),
  Type.Literal("reviewer"),
  Type.Literal("merger"),
  Type.Literal("heartbeat"),
  Type.Literal("validation"),
], {
  description: "Drop rows attributed to this session lane before paging and counting. Omit to return every lane (default) — the row label names each row's lane, so contamination stays visible.",
});

/*
FNXC:TaskLogsRead 2026-09-09-15:19:
RUFU-204: the task-bound registration previously exposed no target field and its execute discarded caller
intent, so a session bound to card B that asked for card A silently received B's own log and total (the
wrong-task read resolution that produced a false log-contamination incident and inverts fleet stall
detection). task_id is the canonical engine spelling (matching chatTaskLogsReadParams); id is accepted as
an alias because models that hop surfaces pass the pi/CLI field name. Omitting both preserves the
existing bound-card default.
*/
export const taskLogsReadParams = Type.Object({
  task_id: Type.Optional(Type.String({ description: "Read this card's log instead of the bound card's (e.g. FN-001). Omit to read the task bound to this session." })),
  id: Type.Optional(Type.String({ description: "Alias for task_id (the pi/CLI spelling): read this card's log instead of the bound card's." })),
  limit: Type.Optional(Type.Number({ description: "Maximum matching entries to return (default 100)." })),
  offset: Type.Optional(Type.Number({ description: "Number of matching entries to skip from the newest entry (default 0)." })),
  type: Type.Optional(agentLogTypeParams),
  detail: Type.Optional(agentLogDetailModeParams),
  exclude_lane: Type.Optional(agentLogLaneParams),
});

export const chatTaskLogsReadParams = Type.Object({
  task_id: Type.String({ description: "Task ID whose agent log to read (e.g. FN-001)." }),
  limit: Type.Optional(Type.Number({ description: "Maximum matching entries to return (default 100)." })),
  offset: Type.Optional(Type.Number({ description: "Number of matching entries to skip from the newest entry (default 0)." })),
  type: Type.Optional(agentLogTypeParams),
  detail: Type.Optional(agentLogDetailModeParams),
  exclude_lane: Type.Optional(agentLogLaneParams),
});

/*
FNXC:TaskListNarrowingHonesty 2026-12-15-01:10 (RUFU-1338):
This schema was `Type.Object({})` while the shared truncation hint it prints told callers to "narrow with
column/limit" — a control this surface did not declare and its execute did not read, so a heartbeat agent
was told to use a filter it could not supply. The two parameters now exist, are described, and are
executed through `applyTaskListNarrowing` below. `column` is an exact column id (a project may rename its
lanes, so it is a free string, not the legacy enum); `limit` omitted lists every active card.
The exported name `taskListParams` is re-exported from `packages/engine/src/index.ts` and must survive.
*/
export const taskListParams = Type.Object({
  column: Type.Optional(Type.String({
    description: "Filter to one exact column id (e.g. 'in-review'). A project may rename its lanes, so this is the column's own id, not a generic role. Omitted lists every active card.",
  })),
  limit: Type.Optional(Type.Number({
    description: "Max tasks to list. Omitted lists every active card; a sub-1 or non-integer value is treated as omitted.",
  })),
});

export const taskShowParams = Type.Object({
  id: Type.String({ description: "Task ID (e.g. FN-001)" }),
  /*
  FNXC:CommentDelivery 2026-09-27-16:45 (RUFU-259):
  Optional comment/steering bodies by id. A wake delta that names a triggering comment id is now a
  promise the body is readable from an agent lane, and this parameter is where that promise is kept
  (`packages/engine/src/task-comment-read.ts`). Omitted, the rendered card is exactly what it was
  before, so no existing caller pays the tokens.
  */
  commentIds: Type.Optional(Type.Array(Type.String(), {
    description: "Optional comment or steering-comment ids to return bodies for (e.g. the ids a wake delta named). Resolved against both `comments` and `steeringComments`.",
    maxItems: 20,
  })),
});

export const taskSearchParams = Type.Object({
  query: Type.String({ minLength: 1, description: "Search query" }),
  includeDone: Type.Optional(Type.Boolean({ description: "Include done tasks (default false)" })),
  limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50, description: "Max results (default 20, max 50)" })),
});

export const historyReadParams = Type.Object({
  query: Type.Optional(Type.String({ description: "Search task IDs, titles, and completion summaries" })),
  from: Type.Optional(Type.String({ description: "First UTC day, YYYY-MM-DD (inclusive)" })),
  to: Type.Optional(Type.String({ description: "Last UTC day, YYYY-MM-DD (inclusive)" })),
  limit: Type.Optional(Type.Number({ minimum: 1, description: "Max entries (default 20, max 50)" })),
});

export const installWorktreeDependenciesParams = Type.Object({
  action: Type.Union([Type.Literal("install"), Type.Literal("none")], {
    description: "Run an engine-observed dependency install, or record a reasoned absence of an install step.",
  }),
  command: Type.Optional(Type.String({ minLength: 1, description: "Required for action=install; command executed by Fusion in the task worktree." })),
  reason: Type.Optional(Type.String({ minLength: 1, description: "Required for action=none; why this dependency evidence needs no install step." })),
  repository: Type.Optional(Type.String({ minLength: 1, description: "Workspace-relative repository path when this task has multiple configured repositories." })),
});

export const taskDocumentWriteParams = Type.Object({
  key: Type.String({
    description: "Document key (e.g., 'plan', 'notes', 'research'). Alphanumeric, hyphens, underscores, 1-64 chars.",
  }),
  content: Type.String({ description: "Document content to store" }),
  author: Type.Optional(Type.String({ description: "Who is writing (default: 'agent')" })),
  expected_revision: Type.Optional(Type.Integer({ minimum: 0, description: "CAS precondition: 0 requires absence; a positive value must match the current revision." })),
  expected_content_hash: Type.Optional(Type.String({ pattern: "^sha256:[0-9a-f]{64}$", description: "CAS precondition: current exact-content SHA-256 (`sha256:<64 lowercase hex>`) must match." })),
  task_id: crossCardWriteTargetParam,
});

export const taskDocumentReadParams = Type.Object({
  key: Type.Optional(
    Type.String({ description: "Document key to read. Omit to list all documents for this task." }),
  ),
  task_id: crossCardWriteTargetParam,
});

/*
FNXC:PromptWriteStaging 2026-11-30-07:40 (RUFU-1067):
One document, two channels. Before this, `content` alone was the contract, and `content` arrives as a
single tool-call argument: a specification larger than one assistant message's output budget can never
land, because the runtime refuses the whole call ("the response hit the output token limit, so its
arguments may be truncated") and our writer never runs. Measured on RUFU-1044: 226 such refusals in 13.5 h
over a 59 973 B PROMPT.md, zero bytes written, no refusal code anywhere.

`stage` therefore adds the assembly path (`start` -> `append`* -> `commit`) while the single-call path
stays byte-for-byte what it was: `stage` is optional, and omitting it runs exactly the old sequence.
`content` became optional in the SCHEMA only because `commit` carries no body; the runtime check below
still requires the string for every other shape, and `content-required` says so. Publishing remains the
single guarded seam (`updateTaskUnlocked` + its guards + read-back) in both channels.
*/
export const taskPromptWriteParams = Type.Object({
  content: Type.Optional(Type.String({ description: "Complete replacement content for this task's PROMPT.md. Required unless stage is 'commit'." })),
  stage: Type.Optional(Type.Union([Type.Literal("start"), Type.Literal("append"), Type.Literal("commit")], {
    description:
      "Assembly channel for a body larger than one assistant message can carry. 'start' opens a staging buffer with the first part, 'append' adds the next part, 'commit' publishes the assembled document through this tool's normal guarded write and clears the buffer. Omit for a single-call complete-document write.",
  })),
});

export const taskFileScopeAddParams = Type.Object({
  files: Type.Array(
    Type.String({
      description:
        "A repo-relative file path or glob to add to the task's File Scope, e.g. `packages/engine/src/foo.ts` or `packages/dashboard/app/**`. No leading slash, no `..`, no URLs or git refs.",
    }),
    { minItems: 1, description: "One or more files/globs to add to this task's ## File Scope." },
  ),
  reason: Type.Optional(
    Type.String({ description: "Short reason these files must be edited (recorded in the agent log)." }),
  ),
});

export const chatTaskDocumentWriteParams = Type.Object({
  task_id: Type.String({ description: "Task ID to write the document to (e.g. 'FN-001')." }),
  key: Type.String({
    description: "Document key (e.g., 'plan', 'notes', 'research'). Alphanumeric, hyphens, underscores, 1-64 chars.",
  }),
  content: Type.String({ description: "Document content to store" }),
  author: Type.Optional(Type.String({ description: "Who is writing (default: 'agent')" })),
  expected_revision: Type.Optional(Type.Integer({ minimum: 0, description: "CAS precondition: 0 requires absence; a positive value must match the current revision." })),
  expected_content_hash: Type.Optional(Type.String({ pattern: "^sha256:[0-9a-f]{64}$", description: "CAS precondition: current exact-content SHA-256 (`sha256:<64 lowercase hex>`) must match." })),
});

export const chatTaskDocumentReadParams = Type.Object({
  task_id: Type.String({ description: "Task ID to read documents from (e.g. 'FN-001')." }),
  key: Type.Optional(
    Type.String({ description: "Document key to read. Omit to list all documents for this task." }),
  ),
});

const ARTIFACT_TYPE_VALUES = ["document", "image", "video", "audio", "other"] as const;
const artifactTypeSchema = Type.Union(ARTIFACT_TYPE_VALUES.map((type) => Type.Literal(type)), {
  description: "Artifact type: document, image, video, audio, or other.",
});

export const artifactRegisterParams = Type.Object({
  type: artifactTypeSchema,
  title: Type.String({ description: "Human-readable artifact title." }),
  description: Type.Optional(Type.String({ description: "Optional longer artifact description or caption." })),
  mimeType: Type.Optional(Type.String({ description: "Optional MIME type, e.g. text/markdown or image/png." })),
  uri: Type.Optional(Type.String({ description: "Optional URI/path reference when content is stored elsewhere." })),
  content: Type.Optional(Type.String({ description: "Optional inline text content for document/text artifacts." })),
  dataBase64: Type.Optional(Type.String({ description: "Optional base64-encoded binary payload for image artifacts, e.g. PNG bytes; omit content, uri, and path when provided." })),
  path: Type.Optional(Type.String({ description: "Optional local file path to a media file you already saved (screenshot, wireframe, mockup, recording). The file is copied into managed artifact storage. Preferred over dataBase64 for files on disk. Omit content, uri, and dataBase64 when provided." })),
  taskId: Type.Optional(Type.String({ description: "Optional associated task ID (e.g. 'FN-001')." })),
});

export const artifactListParams = Type.Object({
  type: Type.Optional(artifactTypeSchema),
  authorId: Type.Optional(Type.String({ description: "Filter by registering author/agent ID." })),
  taskId: Type.Optional(Type.String({ description: "Filter by associated task ID." })),
  search: Type.Optional(Type.String({ description: "Search artifact titles, descriptions, content, and task metadata." })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of artifacts to return." })),
  offset: Type.Optional(Type.Number({ description: "Number of artifacts to skip." })),
  /*
  FNXC:ArtifactRetraction 2026-11-11-12:18 (RUFU-433): retracted (VOID) artifacts are hidden from the
  default listing, because the harm being removed is a false review artifact being *findable* by an
  ordinary browse of the registry. Seeing one therefore has to be an explicit opt-in, so this is an
  opt-in flag rather than a filter an agent can satisfy by accident while looking for something else.
  */
  includeRetracted: Type.Optional(Type.Boolean({ description: "Include retracted (VOID) artifacts, which are hidden by default. A VOID row is labelled as such and its content is not readable." })),
});

export const artifactViewParams = Type.Object({
  id: Type.String({ description: "Artifact ID to view." }),
});

/*
FNXC:ArtifactRetraction 2026-11-11-12:18 (RUFU-433):
The registry's first way out. A review artifact is merge-grade input that executors, reviewers, and the
operator read before deciding to merge, and until now the surface only ever ADDED: a false, mis-attached,
stale, duplicated, or sensitive-leaking artifact could only be countered by registering ANOTHER artifact
disclaiming it, which thickens the very layer the false evidence sits in.

`reason` is a REQUIRED parameter and is deliberately a plain required string rather than an optional field
validated downstream: an unexplained retraction is indistinguishable from the same mistake being repeated,
and the reason is the only thing a VOID tile or a VOID tool answer can show. It is stored on the artifact
and written to the History line of the card the artifact was attached to; it never enters run-audit
metadata, which carries ids/counts/fixed enums only.

There is no `fn_artifact_restore`: restoring is operator-only, because an agent that could un-retract its
own retraction could launder a claim back into the gallery after the reason for withdrawing it was read.
*/
export const artifactRetractParams = Type.Object({
  id: Type.String({ description: "Artifact ID to retract. Only an artifact this agent itself registered can be retracted." }),
  reason: Type.String({ description: "Required short sentence explaining why the artifact no longer stands (e.g. registered against the wrong head or card, superseded, duplicated, contains sensitive data). Recorded on the artifact and on the card it was attached to." }),
});

export const chatArtifactRegisterParams = Type.Object({
  type: artifactTypeSchema,
  title: Type.String({ description: "Human-readable artifact title." }),
  description: Type.Optional(Type.String({ description: "Optional longer artifact description or caption." })),
  mimeType: Type.Optional(Type.String({ description: "Optional MIME type, e.g. text/markdown or image/png." })),
  uri: Type.Optional(Type.String({ description: "Optional URI/path reference when content is stored elsewhere." })),
  content: Type.Optional(Type.String({ description: "Optional inline text content for document/text artifacts." })),
  dataBase64: Type.Optional(Type.String({ description: "Optional base64-encoded binary payload for image artifacts, e.g. PNG bytes; omit content, uri, and path when provided." })),
  path: Type.Optional(Type.String({ description: "Optional local file path to a media file you already saved (screenshot, wireframe, mockup, recording). The file is copied into managed artifact storage. Preferred over dataBase64 for files on disk. Omit content, uri, and dataBase64 when provided." })),
  task_id: Type.String({ description: "Associated task ID (e.g. 'FN-001')." }),
});

export const chatArtifactListParams = Type.Object({
  type: Type.Optional(artifactTypeSchema),
  authorId: Type.Optional(Type.String({ description: "Filter by registering author/agent ID." })),
  task_id: Type.String({ description: "Associated task ID to list artifacts for." }),
  search: Type.Optional(Type.String({ description: "Search artifact titles, descriptions, content, and task metadata." })),
  limit: Type.Optional(Type.Number({ description: "Maximum number of artifacts to return." })),
  offset: Type.Optional(Type.Number({ description: "Number of artifacts to skip." })),
  /*
  FNXC:ArtifactRetraction 2026-11-11-15:12 (RUFU-433): the chat lane's list description already told the planner
  that VOID rows are hidden unless `includeRetracted` is set, while this schema did not declare the field — so the
  one lane that authored artifacts of its own could read its own tool description and be refused by its own
  schema. Declaring it here keeps the promise and the parameters one fact.
  */
  includeRetracted: Type.Optional(Type.Boolean({ description: "Include retracted (VOID) artifacts, which are hidden by default. A VOID row is labelled as such and its content is not readable." })),
});

export const workflowListParams = Type.Object({});

export const workflowGetParams = Type.Object({
  workflow_id: Type.String({
    description:
      "The workflow definition ID to fetch (e.g. 'WF-003', or a 'builtin:*' id). " +
      "Use fn_workflow_list to discover available IDs.",
  }),
});

export const workflowSelectParams = Type.Object({
  workflow_id: Type.String({
    description:
      "The workflow definition ID to select (e.g. 'WF-003', or a 'builtin:*' id). " +
      "Use fn_workflow_list to discover available IDs.",
  }),
  task_id: Type.Optional(
    Type.String({ description: "Task to assign the workflow to. Defaults to the current task." }),
  ),
});

export const taskPromoteParams = Type.Object({
  task_id: Type.Optional(
    Type.String({ description: "Held task to promote. Defaults to the current task." }),
  ),
});

/*
FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
`fn_task_boost` takes an OPTIONAL target exactly like `fn_workflow_select`/`fn_task_promote`: a bound
session defaults to its own card, an unbound coordination session must name the card. The boost tool
is the agent lever for the FN-509 dispatch queue; the rank it writes is NOT permission to start.
*/
export const taskBoostParams = Type.Object({
  task_id: Type.Optional(
    Type.String({ description: "Task to boost in its dispatch queue. Defaults to the task bound to this session; an unbound coordination session must name the card." }),
  ),
});

/*
FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
The standing read has no ambient card to fall back to (its factory carries no bound id), so the target
is required - the same honesty rule `fn_task_promote`'s neighbours follow for required targets.
*/
export const taskQueueStandingParams = Type.Object({
  task_id: Type.String({ description: "Task whose queue standing to read (e.g. FN-001)." }),
});

/*
FNXC:ForkedProductLine 2026-11-22-03:30 (RUFU-564):
Archive parameter shapes, re-adopted with the tools. `removeLineageReferences` exists because the archive gate
refuses a parent while a live child still references it — the same lineage contract `fn_task_delete` carries.
*/
export const taskArchiveParams = Type.Object({
  id: Type.String({ description: "Task ID to archive from any live column (e.g. FN-001)." }),
  removeLineageReferences: Type.Optional(Type.Boolean({ description: "When true, clear incoming lineage-parent references (child sourceParentTaskId) before archiving, so a task still referenced as a lineage parent can be archived." })),
});

export const taskDeleteParams = Type.Object({
  id: Type.String({ description: "Task ID to delete (e.g. FN-001)" }),
  allowResurrection: Type.Optional(Type.Boolean({ description: "When true, mark this tombstone as explicitly reusable for future recreation." })),
  removeLineageReferences: Type.Optional(Type.Boolean({ description: "When true, clear incoming lineage-parent references before deleting." })),
});

export const taskUnarchiveParams = Type.Object({
  id: Type.String({ description: "Task ID to unarchive (e.g. FN-001). Must be in 'archived' column." }),
});

export const taskRetryParams = Type.Object({
  id: Type.String({ description: "Task ID to retry (e.g. FN-001)." }),
});

export const taskPauseParams = Type.Object({
  id: Type.String({ description: "Task ID (e.g. FN-001)" }),
});

export const taskUnpauseParams = Type.Object({
  id: Type.String({ description: "Task ID (e.g. FN-001)" }),
});

/*
FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
`reason` is required here and not on pause/unpause because the durable park is a claim about the
card's delivery state, and a claim with no stated evidence is how an honest-looking lever becomes a
parking lot. It lands on the card as the fence message the operator reads.
*/
export const taskParkForOperatorParams = Type.Object({
  id: Type.String({ description: "Task ID to park for operator closure (e.g. FN-001)" }),
  reason: Type.String({ description: "Why only a human may close this card - what already landed or was withdrawn, and where. Names the delivery evidence (commit/PR/task id) when known." }),
});

/*
FNXC:OutsideWorkflowClosure 2026-12-01-13:49 (RUFU-1270):
The durable-agent / chat-lane parameter shape for the RUFU-1144 closure. `reason` alone is never
authorization (the store's ladder step 3/4 says so), so both carry fields are optional and BOTH are
forwarded verbatim to the seam, which validates them against the durable rows on the card. A caller-
supplied id cannot manufacture authority: it can only point at a human decision that already exists.
*/
export const taskCloseExternalParams = Type.Object({
  id: Type.String({ description: "Task ID to close (e.g. FN-001)" }),
  reason: Type.String({ description: "Why the card is delivered outside the workflow (commit/PR/task evidence where known). Stored verbatim on the closure record and the card's History line. Never authorization on its own." }),
  operatorCommentId: Type.Optional(Type.String({ description: "Id of an operator-authored comment ON THIS CARD that asked for this closure. Optional only because the redeemed approval-request path carries the same authority." })),
  approvalRequestId: Type.Optional(Type.String({ description: "Id of an approval request for THIS card that the operator has already approved. The store re-reads the row and refuses anything pending, denied, or bound to another card." })),
  /*
  FNXC:OutsideWorkflowClosure 2026-12-01-15:38 (RUFU-1270):
  Id of the operator's own chat message (a `project.chat_messages` row, `msg-…`) that ordered THIS card closed.
  The third carrier: the store re-reads the row and requires role=user, no machine marker, a session bound to
  the acting agent, this card named, a closure verb, and a seven-day window. Omit it on a chat surface — the
  surface resolves it out of the live conversation, so the operator never has to quote himself.
  */
  operatorChatMessageId: Type.Optional(Type.String({ description: "Id of the operator's chat message (msg-…) that asked for THIS card to be closed. The store proves the row is a human send in a session bound to you, names this card, carries a closure verb, and is within seven days." })),
  /*
  FNXC:OutsideWorkflowClosure 2026-12-20-00:40 (RUFU-1279):
  The content-probe tier of the delivery ladder. Branch-tip containment alone no longer proves
  delivery (a husk branch's tip IS a trunk commit by construction), so when the card has no own
  contained commit and no attributed trunk commit, name the deliverable here — a probe nobody named
  proves nothing. Forwarded verbatim to the seam, which measures each named probe with the
  exit-code discipline (0 = present, 1 = absent, anything else = unmeasurable).
  */
  deliveryProbe: Type.Optional(Type.Object({
    trunkPath: Type.Optional(Type.String({ description: "Path that must exist in the trunk tree (proved via git cat-file -e <trunk>:<path>)." })),
    trunkLiteral: Type.Optional(Type.String({ description: "Literal that must be found in the trunk via git grep -l -F." })),
    cardDocumentKey: Type.Optional(Type.String({ description: "Key of a card document that must return content through the card's documents." })),
  })),
});

export const taskDuplicateParams = Type.Object({
  id: Type.String({ description: "Source task ID to duplicate (e.g. FN-001)" }),
});

export const taskMergeParams = Type.Object({
  task_id: Type.String({ description: "The task ID to merge into the current task." }),
});

export const taskAddDepParams = Type.Object({
  task_id: Type.String({ description: "The ID of the task to depend on (e.g. \"KB-001\")" }),
  confirm: Type.Optional(Type.Boolean({ description: "Set to true to confirm adding the dependency. Required because adding a dependency to an in-progress task will stop execution and discard current work." })),
});

export const STEP_STATUSES = ["pending", "in-progress", "done", "skipped"] as const;

export const taskUpdateParams = Type.Object({
  step: Type.Optional(Type.Number({ description: "Step number (0-indexed; matches the `### Step N:` numbers in PROMPT.md — Step 0 is Preflight). Omit when updating only custom_fields/dependencies." })),
  status: Type.Optional(Type.Union(
    STEP_STATUSES.map((s) => Type.Literal(s)),
    { description: "New status: pending, in-progress, done, or skipped. Required when step is set." },
  )),
  summary: Type.Optional(Type.String({ description: "2-4 plain-language sentences describing what THIS step actually delivered (files/behavior changed, verification run). Required when status is 'done'. Shown to the operator in the task History tab." })),
  /*
  FNXC:TaskTitleDerivation 2026-09-26-04:45:
  RUFU-295: this parameter is the agent-reachable rename. Before it, a card mis-titled by its own creator
  (`## Pôvodný popis`, a whole pasted markdown body) had exactly one remedy — an operator editing the card in
  the dashboard — because the CLI exposed no title edit and `deleteTask` refuses a creator's own card. Junk
  shapes are refused by core's `describeTaskTitleRejection`, shared with `fn task rename`, so the two edges
  cannot disagree about what counts as a title.
  */
  title: Type.Optional(Type.String({
    description:
      "Optional one-line card title — the remediation path for a card whose title came out as markdown " +
      "boilerplate or a multi-line body. Must be a single non-empty line, never a `## …` heading, and at most " +
      "220 characters. The store keeps the card's PROMPT.md heading in sync with the new title.",
  })),
  dependencies: Type.Optional(Type.Array(Type.String(), {
    description: "Optional task dependency array. Replaces existing dependencies. Pass ['FN-001', 'FN-002'] to set dependencies. Pass [] to clear all dependencies. Omit parameter to preserve existing dependencies.",
  })),
  custom_fields: Type.Optional(Type.Record(Type.String(), Type.Unknown(), {
    description:
      "Optional patch of workflow-defined custom field values, keyed by field id. " +
      "Values are validated against the task's workflow field schema (type/enum membership); " +
      "pass null for a field to clear it. Rejected writes return the offending field id and reason. " +
      "Only fields declared by the task's workflow may be written.",
  })),
});

export const workflowCreateParams = Type.Object({
  name: Type.String({ description: "Workflow name (required, non-empty)." }),
  description: Type.Optional(Type.String({ description: "Optional human-readable description." })),
  icon: Type.Optional(Type.String({ description: "Optional compact plain-text icon for this custom workflow." })),
  ir: Type.Unknown({
    description:
      "Workflow graph (intermediate representation). Validated server-side; a malformed graph is rejected.",
  }),
  layout: Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), {
      description: "Optional node layout map keyed by node id.",
    }),
  ),
  confirm_policy_escalation: Type.Optional(
    Type.Boolean({
      description:
        "Set true to confirm binding a column to an agent whose permission policy is broader " +
        "(more privileged) than the project default. Required when such a binding is present; " +
        "the create is otherwise rejected naming the offending column.",
    }),
  ),
});

export const workflowValidateParams = Type.Object({
  workflow_id: Type.Optional(
    Type.String({
      description:
        "Workflow definition ID to dry-run validate (e.g. 'WF-003', or a 'builtin:*' id). " +
        "Use either workflow_id or ir; validation performs no persistence.",
    }),
  ),
  ir: Type.Optional(
    Type.Unknown({
      description:
        "Inline workflow graph (intermediate representation) to dry-run validate. " +
        "Use either ir or workflow_id; validation performs no persistence.",
    }),
  ),
  confirm_policy_escalation: Type.Optional(
    Type.Boolean({
      description:
        "Set true to confirm that validating column-agent bindings may allow a broader agent policy. " +
        "This is checked exactly like create/update but never persists anything.",
    }),
  ),
});

export const workflowUpdateParams = Type.Object({
  workflow_id: Type.String({ description: "The workflow definition ID to update (built-ins cannot be edited)." }),
  name: Type.Optional(Type.String({ description: "New name." })),
  description: Type.Optional(Type.String({ description: "New description." })),
  icon: Type.Optional(Type.String({ description: "New compact plain-text icon; blank clears it." })),
  ir: Type.Optional(Type.Unknown({ description: "Replacement workflow graph (validated server-side)." })),
  layout: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Replacement node layout map." })),
  rehome_to: Type.Optional(
    Type.String({
      description:
        "When an IR update removes a column that still holds cards, supply the column id to re-home those occupants into. " +
        "Required to resolve an OccupiedColumns conflict; the target must exist in the new IR.",
    }),
  ),
  confirm_policy_escalation: Type.Optional(
    Type.Boolean({
      description:
        "Set true to confirm binding a column to an agent whose permission policy is broader " +
        "(more privileged) than the project default. Required when such a binding is present; " +
        "the update is otherwise rejected naming the offending column.",
    }),
  ),
});

export const workflowDeleteParams = Type.Object({
  workflow_id: Type.String({ description: "The workflow definition ID to delete (built-ins cannot be deleted)." }),
});

export const workflowSettingsParams = Type.Object({
  action: Type.Union([Type.Literal("get"), Type.Literal("set")], {
    description:
      "`get` reads the stored setting VALUES plus the engine-effective values for the workflow; " +
      "`set` writes values (requires `values`).",
  }),
  workflow_id: Type.String({
    description:
      "The workflow whose setting VALUES to read/write (e.g. 'WF-003', or a 'builtin:*' id). " +
      "Values are scoped per (workflow, project). Built-in workflow VALUES are writable even though " +
      "built-in DECLARATIONS are not (declarations are edited via the workflow IR's `settings`). " +
      "Values are validated against THIS workflow's declared settings (use fn_workflow_get to inspect them).",
  }),
  values: Type.Optional(
    Type.Record(Type.String(), Type.Unknown(), {
      description:
        "For action='set': a map of settingId → value to write. A `null` value DELETES the override " +
        "(null-as-delete). Each value is validated against the named workflow's declaration; on ANY " +
        "rejection (unknown-setting/type-mismatch/enum-violation/no-settings-defined) nothing is " +
        "persisted and the typed rejection list is returned.",
    }),
  ),
});

export const traitListParams = Type.Object({});

export const reflectOnPerformanceParams = Type.Object({
  focus_area: Type.Optional(
    Type.String({ description: "Optional focus area for reflection (e.g., 'code quality', 'speed', 'testing')" }),
  ),
});

export const readEvaluationsParams = Type.Object({});

export const updateIdentityParams = Type.Object({
  soul: Type.Optional(Type.String({ description: "Updated soul/personality text" })),
  instructionsText: Type.Optional(Type.String({ description: "Updated operating instructions" })),
  memory: Type.Optional(Type.String({ description: "Updated agent memory text" })),
});

export const goalListParams = Type.Object({
  status: Type.Optional(
    Type.Union([
      Type.Literal("active"),
      Type.Literal("archived"),
      Type.Literal("all"),
    ], { description: "Filter by goal status (default: active)" }),
  ),
});

export const goalShowParams = Type.Object({
  id: Type.String({ description: "Goal ID (G-…)" }),
});

export const listAgentsParams = Type.Object({
  role: Type.Optional(
    Type.String({ description: "Filter by agent role/capability (e.g., 'executor', 'reviewer', 'qa')" }),
  ),
  state: Type.Optional(
    Type.String({ description: "Filter by agent state (e.g., 'idle', 'active', 'running')" }),
  ),
  includeEphemeral: Type.Optional(
    Type.Boolean({ description: "Include ephemeral/runtime agents (default: false)" }),
  ),
});

export const delegateTaskParams = Type.Object({
  agent_id: Type.String({ description: "The agent ID to delegate work to" }),
  description: Type.String({ description: "What needs to be done" }),
  dependencies: Type.Optional(
    Type.Array(Type.String(), { description: "Task IDs this new task depends on (e.g. [\"KB-001\"])" }),
  ),
  workflow_id: Type.Optional(
    Type.String({
      description:
        "Workflow ID to select for the new task (e.g. 'WF-003' or 'builtin:coding'). " +
        "Omit to inherit the project default workflow. Use fn_workflow_list to discover valid IDs.",
    }),
  ),
  /*
  FNXC:TaskTitleHygiene 2026-09-26-02:28 (RUFU-295): delegation names its card like every other create
  surface; omitted keeps the sentence-first derivation from the description.
  */
  title: Type.Optional(Type.String({
    description: "Short card label for the delegated task. Omitted, the label is derived from the first sentence of description.",
  })),
  /*
  FNXC:MissionAdmission 2026-09-20-05:15:
  Delegation uses the same optional-lineage contract as direct creation on every surface.
  */
  mission_lineage: Type.Optional(missionLineageParams),
  override: Type.Optional(Type.Boolean({ description: "Set true to bypass executor-role assignment policy" })),
  /*
  FNXC:TaskOwnershipRead 2026-12-18-22:32 (RUFU-1096 remediation B4): the explicit opt-in for the
  duplicate-canonical routing guard. Delegation normally creates a NEW card; when the duplicate guard
  links an EXISTING canonical instead, overwriting its assignment is refused with the current holder
  named unless the caller says takeOwnership: true.
  */
  takeOwnership: Type.Optional(Type.Boolean({ description: "Set true to re-bind an existing duplicate canonical card's agent even when the derived ownership answer names a current holder (another durable agent, a checkout lease, a live execution lane, or an unanswerable read). Without it, that re-bind is refused with the holder named." })),
});

export const taskAssignParams = Type.Object({
  task_id: Type.String({ description: "Task ID to assign (e.g. FN-001)" }),
  agent_id: Type.String({ description: "Durable agent ID to assign to the task" }),
  override: Type.Optional(Type.Boolean({ description: "Set true to bypass executor-role assignment policy" })),
  /*
  FNXC:TaskOwnershipRead 2026-12-18-20:03 (RUFU-1096):
  The explicit opt-in that performs a re-bind of a card another agent or lane already holds. Without it
  the tool refuses with the named holder instead of silently overwriting the assignment — the read half
  of the RUFU-353 mis-bind shape. `override` stays the ROLE bypass it always was; this is the ownership
  bypass, and the two are independent.
  */
  takeOwnership: Type.Optional(Type.Boolean({ description: "Set true to re-bind the card even when the derived ownership answer names a current holder (another durable agent, a checkout lease, or a live execution lane) OR when the ownership read could not answer (unknown). Without it, a re-bind of a held or unreadable card is refused with the holder named." })),
});

export const getAgentConfigParams = Type.Object({
  agent_id: Type.String({ description: "The agent ID to read configuration for" }),
});

export const updateAgentConfigParams = Type.Object({
  agent_id: Type.String({ description: "The agent ID to update" }),
  soul: Type.Optional(Type.String({ description: "Agent personality/identity text", maxLength: 10000 })),
  instructions_text: Type.Optional(Type.String({ description: "Inline custom instructions", maxLength: 50000 })),
  instructions_path: Type.Optional(Type.String({ description: "Path to instructions markdown file", maxLength: 500 })),
  heartbeat_procedure_path: Type.Optional(Type.String({ description: "Path to heartbeat procedure markdown file", maxLength: 500 })),
  heartbeat_interval_ms: Type.Optional(Type.Number({ description: "Heartbeat polling interval in ms", minimum: 1000 })),
  heartbeat_timeout_ms: Type.Optional(Type.Number({ description: "Heartbeat timeout in ms", minimum: 5000 })),
  max_concurrent_runs: Type.Optional(Type.Number({ description: "Max concurrent heartbeat runs", minimum: 1 })),
  message_response_mode: Type.Optional(Type.Union([
    Type.Literal("immediate"),
    Type.Literal("on-heartbeat"),
  ], { description: "How agent responds to messages" })),
});

export const createAgentParams = Type.Object({
  name: Type.String({ description: "Name for the new agent" }),
  role: Type.Union([
    Type.Literal("triage"),
    Type.Literal("executor"),
    Type.Literal("reviewer"),
    Type.Literal("merger"),
    Type.Literal("engineer"),
    Type.Literal("custom"),
  ], { description: "Agent role/capability" }),
  soul: Type.Optional(Type.String({ description: "Agent personality/identity text", maxLength: 10000 })),
  instructions_text: Type.Optional(Type.String({ description: "Inline custom instructions", maxLength: 50000 })),
  instructions_path: Type.Optional(Type.String({ description: "Path to instructions markdown file", maxLength: 500 })),
  reportsTo: Type.Optional(Type.String({ description: "Manager agent ID. Defaults to the calling agent." })),
  heartbeat_interval_ms: Type.Optional(Type.Number({ description: "Heartbeat polling interval in ms", minimum: 1000 })),
  heartbeat_timeout_ms: Type.Optional(Type.Number({ description: "Heartbeat timeout in ms", minimum: 5000 })),
  max_concurrent_runs: Type.Optional(Type.Number({ description: "Max concurrent heartbeat runs", minimum: 1 })),
  message_response_mode: Type.Optional(Type.Union([
    Type.Literal("immediate"),
    Type.Literal("on-heartbeat"),
  ], { description: "How agent responds to messages" })),
});

export const deleteAgentParams = Type.Object({
  agent_id: Type.String({ description: "Agent ID to delete" }),
  force: Type.Optional(Type.Boolean({ description: "Force delete even if the agent currently holds a checkout lease" })),
  reassign_to: Type.Optional(Type.String({ description: "Optional replacement agent ID for tasks currently assigned to the deleted agent" })),
});

export const sendMessageParams = Type.Object({
  to_id: Type.Optional(Type.String({ description: "Recipient ID. When replying, omit to deliver to the parent sender; otherwise provide the exact ID from fn_read_messages." })),
  content: Type.String({ description: "Message body (1-2000 characters)" }),
  type: Type.Optional(Type.Union([
    Type.Literal("agent-to-agent"),
    Type.Literal("agent-to-user"),
  ], { description: "Message type. Required for explicit non-dashboard user recipients; inferred from a valid reply parent when omitted." })),
  reply_to_message_id: Type.Optional(
    Type.String({ description: "Optional ID of the message you are replying to. Parent-based recipient inference is allowed only when that message was addressed to you." }),
  ),
  mail_kind: Type.Optional(Type.Union([
    Type.Literal("message"), Type.Literal("report"), Type.Literal("approval"),
  ], { description: "Structural mail kind. Use report for a composed writeup; approval is engine-managed." })),
  report: Type.Optional(Type.Object({
    title: Type.String({ description: "Report title" }),
    sections: Type.Array(Type.Object({ heading: Type.String(), body: Type.String() }), { description: "Non-empty report sections" }),
  }, { description: "Structured report payload for mail" })),
});

export const readMessagesParams = Type.Object({
  unread_only: Type.Optional(Type.Boolean({ description: "Only return unread messages (default: true)" })),
  limit: Type.Optional(Type.Number({ description: "Max messages to return (default: 20)" })),
});

/*
FNXC:HeartbeatMessageAck 2026-11-10-02:46 (RUFU-348):
There is deliberately no `all` / bulk flag here. The engine's own post-run sweep consumes exactly the
ids a run surfaced (agent-heartbeat.ts:5805), because measuring the live run store found a blanket
`markAllAsRead` sweeping 162 messages read that agents had never been shown (STAS-300). A bulk ack
reachable from the tool would reintroduce that over-clear from the other side: mail that arrived while
the current run was in flight was never in its prompt, and an id-list-only surface is what keeps
consumption provable against what the agent actually read.
*/
export const ackMessagesParams = Type.Object({
  message_ids: Type.Array(Type.String({ description: "One inbox message id you have finished handling" }), {
    minItems: 1,
    maxItems: 50,
    description: "Ids of YOUR OWN inbox messages to mark as handled. Ids addressed to anyone else are refused.",
  }),
});

export const postRoomMessageParams = Type.Object({
  roomId: Type.String({ description: "Room ID to post into" }),
  content: Type.String({ description: "Room message body (1-2000 characters)" }),
  replyToMessageId: Type.Optional(Type.String({ description: "Optional ID of the room message you are replying to" })),
  mentions: Type.Optional(Type.Array(Type.String(), { description: "Optional agent IDs to mention in the room message" })),
});

export const askQuestionParams = Type.Object({
  questions: Type.Array(
    Type.Object({
      question: Type.String({
        description: "The question text shown to the user. Required and must be specific enough to answer.",
      }),
      header: Type.Optional(Type.String({
        description: "Optional short heading for the question card, such as 'Decision needed'.",
      })),
      description: Type.Optional(Type.String({
        description: "Optional helper text explaining why the answer is needed or how it will be used.",
      })),
      options: Type.Optional(Type.Array(Type.Object({
        label: Type.String({ description: "Visible option label the user can choose." }),
        description: Type.Optional(Type.String({ description: "Optional explanatory text for this option." })),
      }), {
        description: "Options for single_select, multi_select, or confirm questions. Select questions require at least one option.",
      })),
      multiSelect: Type.Optional(Type.Boolean({
        description: "Set true when the user may choose multiple options. Prefer type='multi_select' for clarity.",
      })),
      /*
       * FNXC:ChatAskQuestion 2026-09-09-02:42:
       * An agent must be able to append a non-blocking free-text field to a structured form without forcing the user to type filler.
       */
      optional: Type.Optional(Type.Boolean({
        description: "Set true when the user may leave this question unanswered; the card can be submitted without it. Defaults to false (required).",
      })),
      type: Type.Optional(Type.Union([
        Type.Literal("text"),
        Type.Literal("single_select"),
        Type.Literal("multi_select"),
        Type.Literal("confirm"),
      ], {
        description: "Question input type: free text, single option, multiple options, or yes/no confirmation.",
      })),
    }),
    { description: "One or more structured questions to present to the user." },
  ),
});

export const memorySearchParams = Type.Object({
  query: Type.String({ description: "Search terms for durable project memory. Use focused keywords, not a full prompt." }),
  /*
  FNXC:MemoryFocusContract 2026-08-31-19:41:
  RUFU-172 (fixing a promise stale since RUFU-121): the old description told every agent
  that Stash pushes the topic as a `&topic=` param for SQL-enforced filtering. It never
  did — Stash's search route accepts `q`+`limit` only, the param was inert, and RUFU-121
  removed it. No backend in this repo filters by topic. What IS true: the resolved focus
  biases the PROACTIVE per-turn recall cue via a second topic-worded search (RUFU-172
  lane T, core `buildPerTurnMemoryRecallCue`), and topic-aware backends MAY treat the
  tool's `topic` as a ranking hint. The description now states the real contract so
  agents stop believing filtered results come back.
  */
  topic: Type.Optional(Type.String({ description: "RUFU-068: optional read-time focus/topic. 'all', empty, or '*' means whole-project scope. Honest contract: the topic reaches backends as a ranking HINT only — no backend filters results by it (Stash dropped the inert &topic= in RUFU-121), so never post-filter results by topic in-memory either; narrow results by refining `query`. Project identity is a different axis and is ALWAYS applied: the client drops rows another Fusion project wrote (RUFU-1008), so a short result list can mean 'filtered', not 'empty'. The operator's conversation focus additionally biases the proactive recall cue (RUFU-172)." })),
  limit: Type.Optional(Type.Number({ description: "Maximum snippets to return (default: 5, max: 20)" })),
});

export const memoryGetParams = Type.Object({
  /*
  FNXC:MemoryBudget 2026-11-20-11:35 (RUFU-665):
  The cold tier names itself in this description because a path is only usable if the caller knows it can
  be asked for. `ARCHIVE-YYYY-MM-DD.md` is the file budget maintenance moves an agent's or the project's
  oldest verbatim `## ` sections into when `MEMORY.md` passes its byte budget; it is readable here and is
  NOT writable — `fn_memory_append` has no path argument at all, and the file API refuses writes to the
  cold tier, so a retired entry stays the append-only record it claims to be.
  */
  path: Type.String({ description: "Memory path from fn_memory_search, e.g. .fusion/memory/MEMORY.md, .fusion/memory/YYYY-MM-DD.md, or .fusion/memory/ARCHIVE-YYYY-MM-DD.md (the cold tier budget maintenance retired oldest entries into; readable here, never writable)" }),
  startLine: Type.Optional(Type.Number({ description: "1-based start line (default: 1)" })),
  lineCount: Type.Optional(Type.Number({ description: `Number of lines to read (default: ${DEFAULT_MEMORY_GET_LINES}, max: ${MAX_MEMORY_GET_LINES})` })),
});

export const webFetchParams = Type.Object({
  url: Type.String({ description: "URL to fetch (http/https only)" }),
  prompt: Type.Optional(Type.String({ description: "Optional extraction hint for downstream summarization" })),
  timeoutMs: Type.Optional(Type.Number({ description: "Request timeout in milliseconds" })),
  maxBytes: Type.Optional(Type.Number({ description: "Maximum content bytes to return" })),
});

export const researchRunParams = Type.Object({
  query: Type.String({ description: "Research question or topic to investigate" }),
  wait_for_completion: Type.Optional(Type.Boolean({ description: "Wait for completion in this call (default: false)" })),
  max_wait_ms: Type.Optional(Type.Number({ description: "Max wait time when wait_for_completion=true (default: 90000, capped by settings)" })),
});

export const researchListParams = Type.Object({
  status: Type.Optional(Type.Union([
    Type.Literal("pending"),
    Type.Literal("running"),
    Type.Literal("completed"),
    Type.Literal("failed"),
    Type.Literal("cancelled"),
  ], { description: "Optional status filter" })),
  limit: Type.Optional(Type.Number({ description: "Max runs to return (default: 10)" })),
});

export const researchGetParams = Type.Object({
  id: Type.String({ description: "Research run ID" }),
});

export const researchCancelParams = Type.Object({
  id: Type.String({ description: "Research run ID to cancel" }),
});

export const researchRetryParams = Type.Object({
  id: Type.String({ description: "Failed or cancelled research run ID to retry" }),
});

export const memoryAppendParams = Type.Object({
  scope: Type.Optional(Type.Union([
    Type.Literal("project"),
    Type.Literal("agent"),
  ], { description: "project for workspace memory, agent for this agent's private memory" })),
  layer: Type.Union([
    Type.Literal("long-term"),
    Type.Literal("daily"),
  ], { description: "long-term for durable conventions/decisions/pitfalls, daily for running notes/open loops" }),
  content: Type.String({ description: "Markdown content to append. Keep it concise and reusable." }),
});

type MemoryToolSettings = {
  memoryBackendType?: string;
  [key: string]: unknown;
};

type AgentMemoryContext = {
  agentId: string;
  agentName?: string;
  memory?: string | null;
  /*
  FNXC:AgentMemoryIdentity 2026-12-18-11:50 (RUFU-1178):
  The agent id this session's prompt actually inlined under `## Agent Memory`, produced by
  resolveSessionMemoryIdentity and carried here by every lane that passes agentMemory. The append seam
  refuses any write whose target differs from (or lacks) this declaration, naming both ids and both
  memory file paths, so a silent cross-agent write is unreachable. Optional at the type level because
  read-only lanes (chat) construct this context structurally and never reach the append tool; the
  runtime check below is the fail-closed enforcement.
  */
  declaredPromptAgentId?: string | null;
  /** Caller tag naming where the declaration was resolved (executor lane, heartbeat, triage, ...). */
  declaredPromptProvenance?: string;
};

type MemoryToolOptions = {
  agentMemory?: AgentMemoryContext;
  /*
  FNXC:MemoryBudget 2026-11-23-10:27 (RUFU-965):
  Clock for the refused-append landing spot. A note refused by the long-term write ceiling lands in the
  PREVIOUS-calendar-day dated file of the same scope, because the dreams pass overwrites the RUN-DAY file
  with a processed stub (`memory-dreams.ts:158` project, `:221` agent), so today's file is the one place a
  rescued note would be erased. Tests pin that non-obvious choice, so the day has to be injectable; the
  production default is the host clock.
  */
  now?: () => Date;
  /*
  FNXC:MemoryFocusEngine 2026-08-13-15:57: optional per-conversation memory
  focus/topic from the enclosing session (chat_sessions.memory_focus). When set,
  fn_memory_search carries it to searchProjectMemory as the read-time topic.

  FNXC:MemoryFocusContract 2026-09-01-17:44:
  RUFU-172 wording correction: this used to call that a "within-project read filter".
  Nothing filters — no backend narrows its result set by topic (Stash dropped the inert
  &topic= in RUFU-121), so the value is a read-time focus hint. The same resolved focus
  also biases the proactive per-turn recall cue (RUFU-172 lane T).

  FNXC:StashReadScope 2026-11-19-15:24 (RUFU-1008):
  The closing sentence here used to read "Cross-project scope isolation is unaffected either way",
  which was true of the topic and false of the sentence: it implied something else was holding the
  line. Nothing was — a Stash read is scoped by OWNER, so every Fusion project of one operator is one
  readable domain and recall leaked sibling projects' lines. Isolation now has a named owner: a topic
  still never filters, and project identity ALWAYS filters, inside `StashMemoryBackend.search()`
  (`packages/core/src/memory/memory-backend-stash.ts`), which drops any row that cannot prove it was
  written by the asking project.
  */
  focus?: string;
  /*
  FNXC:StashReadAuth 2026-11-12-19:21 (RUFU-994):
  The `TaskStore`-shaped reader that reaches the ONE Stash key resolver. Without it, fn_memory_search
  and fn_memory_get resolved the backend from raw settings, so on the operator's real configuration
  (empty `stashApiKey` setting, key in the global `stash-api-key` secret) both tools queried Stash
  with no `Authorization` header, took a 401, and reported "NONE" — the tool looked like an empty
  memory store while capture kept succeeding. Each tool host passes its own store; absent → today's
  unauthenticated degradation, never a throw.
  */
  secretsReader?: StashSecretsReader;
};

/*
FNXC:StashResultHygiene 2026-11-21-14:40 (RUFU-1088):
This is a STRUCTURAL clone of core's `MemorySearchResult`, not an import — the file-layer hits this tool
produces itself (`.fusion/memory/**`, the agent's own `MEMORY.md`) never pass through a remote backend, so
the tool cannot depend on a backend-owned type. The clone means a field core grows does not arrive here by
itself: `rankingSource` was added to both halves in the same change, because a renderer that cannot see the
label prints the number beside it as relevance, which is the lie RUFU-1088 removes.
*/
type MemorySearchHit = {
  path: string;
  lineStart: number;
  lineEnd: number;
  snippet: string;
  score: number;
  backend: string;
  /**
   * RUFU-1088: set only when the order is not a relevance verdict. The union is spelled out rather than
   * imported so it stays a clone of core's `MemoryRankingSource` — the two must grow together.
   */
  rankingSource?: "positional" | "server-rank-fallback";
};

/*
FNXC:MemoryEmptyReason 2026-11-19-05:15 (RUFU-1012):
The empty answer of `fn_memory_search` used to be the four characters "NONE", which is one reportable
fact out of three distinguishable states. Measured on the operator's own card, the tool returned
"NONE" for a project whose memory was full of relevant Slovak prose — every token had shredded
against it — and "NONE" is exactly what an empty store says too, so the agent concluded it had
nothing to remember and stopped searching. RUFU-994 hit the same shape from the other side (a Stash
401 reported as "NONE"). The reason code travels in `details`, which is where a caller can branch on
it; the visible text keeps its "NONE" prefix so anything that only greps for emptiness still works.
*/
export type MemorySearchEmptyReason = "no-query-terms" | "no-memory-content" | "no-token-match";

/*
FNXC:MemoryIndexTruth 2026-11-24-06:12 (RUFU-927):
The SECOND axis of a memory answer, deliberately NOT a fourth member of the closed set above.
`MemorySearchEmptyReason` answers "why did nothing match?" and is only ever renderable when the page IS
empty. It cannot express the reported failure at all: the operator's card saw 15 rows out of a limit of
15 — a full, confident page — while the project index had refused with `Collection not found` and every
one of those rows came from the agent's own tree. Adding an empty code would have made the lie reachable
again the moment any row arrived.

So the project-lane verdict is a separate, orthogonal field: an answer may return rows AND have a dead
index. Its closed vocabulary lives in core (`MEMORY_PROJECT_LANE_CODES`) because the qmd lane that
measures it lives in core, and the engine re-exports it rather than cloning it — a clone is how two
surfaces start disagreeing about whether an index is alive. `MemorySearchEmptyReason`, its three codes,
its hints, and the tool `description` that lists them are all UNCHANGED: for a page that is genuinely
empty, they remain the truth.
*/
export type MemoryProjectLaneStatus = "answered" | "degraded";
// FNXC:MemoryIndexTruth 2026-11-24-06:55 (RUFU-927): the renderer is imported by value at the top of this
// file (used in both exit branches of fn_memory_search) while the types stay re-exported here, so the
// engine renders the one sentence core owns instead of paraphrasing it — a paraphrase is a second opinion
// about a measurement.
export type { MemoryProjectLaneCode, MemoryProjectLaneVerdict } from "@fusion/core";

const MEMORY_EMPTY_HINTS: Record<MemorySearchEmptyReason, string> = {
  "no-query-terms": "the query carries no usable word token (need at least one word of 2+ characters)",
  "no-memory-content": "no memory file in scope holds any content yet",
  "no-token-match": "every word token was searched and none matched a memory line; try fewer or different words",
};

const log = createLogger("agent-tools");

const MAX_INSTRUCTIONS_TEXT_LENGTH = 50_000;
const MAX_SOUL_LENGTH = 10_000;

const AGENT_MEMORY_ROOT = ".fusion/agent-memory";
const AGENT_MEMORY_FILENAME = "MEMORY.md";
const AGENT_DREAMS_FILENAME = "DREAMS.md";
const agentQmdRefreshState = new Map<string, { lastStartedAt: number; inFlight?: Promise<void> }>();
const AGENT_QMD_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const DAILY_AGENT_MEMORY_RE = /^\d{4}-\d{2}-\d{2}\.md$/;

/*
FNXC:MemoryRanking 2026-11-20-11:25 (RUFU-665):
The cross-scope offset used to be `+ 1000` added to every agent-memory hit — the agent's own note
ALWAYS won, and not because it was more relevant. Read the arithmetic: both lanes now score a window by
the number of DISTINCT query words it contains (`countMemoryTermMatches`), so an agent line matching one
word scored 1001 and a project line matching five scored 5 — a two-hundred-fold lead for the weakest
possible relevance signal. Under it the agent's own file won every contest, including the ones where it
matched almost nothing, and a stale self-note outranked the durable project convention that answered the
query. That is a scope bias dressed as a score, and it is why the ranking looked arbitrary from the card.

The tie is what a tie-break is for: at an EXACT tie (same word count) the agent's own note still wins —
it is the note this agent wrote about its own work, and preferring it is a defensible, stated preference,
not an incantation. One extra matched word on the project side outranks it, because relevance, not
authorship, is the thing being ranked. The value is therefore strictly LESS THAN ONE so it can never
outrank a single additional word match at any window size or word count.
*/
const AGENT_MEMORY_SCOPE_TIEBREAK = 0.5;

export function sanitizeAgentMemoryId(agentId: string): string {
  return agentId.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
}

export function agentMemoryDisplayPath(agentId: string): string {
  return `${AGENT_MEMORY_ROOT}/${sanitizeAgentMemoryId(agentId)}/${AGENT_MEMORY_FILENAME}`;
}

/*
FNXC:AgentMemoryIdentity 2026-12-18-11:55 (RUFU-1178):
The append confirmation now names the resolved target file, so the daily layer gets the same display
shape as the long-term one. Mirrors agentDailyFilePath's date key (UTC calendar day).
*/
function agentDailyDisplayPath(agentId: string, date = new Date()): string {
  return `${AGENT_MEMORY_ROOT}/${sanitizeAgentMemoryId(agentId)}/${date.toISOString().slice(0, 10)}.md`;
}

function agentDreamsDisplayPath(agentId: string): string {
  return `${AGENT_MEMORY_ROOT}/${sanitizeAgentMemoryId(agentId)}/${AGENT_DREAMS_FILENAME}`;
}

function agentMemoryDirectory(rootDir: string, agentId: string): string {
  return join(rootDir, AGENT_MEMORY_ROOT, sanitizeAgentMemoryId(agentId));
}

export function agentMemoryFilePath(rootDir: string, agentId: string): string {
  return join(agentMemoryDirectory(rootDir, agentId), AGENT_MEMORY_FILENAME);
}

function agentDreamsFilePath(rootDir: string, agentId: string): string {
  return join(agentMemoryDirectory(rootDir, agentId), AGENT_DREAMS_FILENAME);
}

function agentDailyFilePath(rootDir: string, agentId: string, date = new Date()): string {
  return join(agentMemoryDirectory(rootDir, agentId), `${date.toISOString().slice(0, 10)}.md`);
}

export async function readAgentMemoryWorkspaceLongTerm(rootDir: string, agentId: string): Promise<string> {
  const safeRoot = typeof rootDir === "string" ? rootDir.trim() : "";
  const safeAgentId = typeof agentId === "string" ? agentId.trim() : "";
  if (!safeRoot || !safeAgentId) {
    return "";
  }

  const filePath = agentMemoryFilePath(safeRoot, safeAgentId);
  try {
    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) {
      return "";
    }
    const content = await readFile(filePath, "utf-8");
    return typeof content === "string" ? content.trim() : "";
  } catch {
    return "";
  }
}

export function qmdAgentMemoryCollectionName(rootDir: string, agentId: string): string {
  const hash = createHash("sha1").update(`${rootDir}:${agentId}`).digest("hex").slice(0, 12);
  return `fusion-agent-memory-${sanitizeAgentMemoryId(agentId).toLowerCase()}-${hash}`;
}

export function buildQmdAgentMemoryCollectionAddArgs(rootDir: string, agentId: string): string[] {
  return [
    "collection",
    "add",
    agentMemoryDirectory(rootDir, agentId),
    "--name",
    qmdAgentMemoryCollectionName(rootDir, agentId),
    "--mask",
    "**/*.md",
  ];
}

export function buildQmdAgentMemorySearchArgs(rootDir: string, agentId: string, query: string, limit = 5): string[] {
  return [
    "search",
    query,
    "--json",
    "--collection",
    qmdAgentMemoryCollectionName(rootDir, agentId),
    "-n",
    String(Math.max(1, Math.min(limit, 20))),
  ];
}

async function syncAgentMemoryFile(rootDir: string, agentMemory?: AgentMemoryContext): Promise<string | null> {
  const content = agentMemory?.memory?.trim();
  if (!agentMemory?.agentId) {
    return null;
  }

  const dir = agentMemoryDirectory(rootDir, agentMemory.agentId);
  await mkdir(dir, { recursive: true });
  const longTermPath = agentMemoryFilePath(rootDir, agentMemory.agentId);
  if (!existsSync(longTermPath)) {
    const title = agentMemory.agentName?.trim()
      ? `# Agent Memory: ${agentMemory.agentName.trim()}`
      : "# Agent Memory";
    const fileContent = `${title}\n\n<!-- Per-agent memory. Keep separate from workspace Project Memory. -->\n\n${content || ""}\n`;
    await writeFile(longTermPath, fileContent, "utf-8");
  }
  const dreamsPath = agentDreamsFilePath(rootDir, agentMemory.agentId);
  if (!existsSync(dreamsPath)) {
    await writeFile(dreamsPath, "# Agent Memory Dreams\n\n<!-- Synthesized patterns from this agent's daily notes. -->\n", "utf-8");
  }
  const dailyPath = agentDailyFilePath(rootDir, agentMemory.agentId);
  if (!existsSync(dailyPath)) {
    await writeFile(dailyPath, `# Agent Daily Memory ${new Date().toISOString().slice(0, 10)}\n\n<!-- Running observations for this agent. -->\n`, "utf-8");
  }
  return agentMemoryDisplayPath(agentMemory.agentId);
}

async function listAgentMemoryFiles(rootDir: string, agentMemory: AgentMemoryContext): Promise<Array<{ absPath: string; displayPath: string }>> {
  await syncAgentMemoryFile(rootDir, agentMemory);
  const dir = agentMemoryDirectory(rootDir, agentMemory.agentId);
  const files = [
    { absPath: agentMemoryFilePath(rootDir, agentMemory.agentId), displayPath: agentMemoryDisplayPath(agentMemory.agentId) },
    { absPath: agentDreamsFilePath(rootDir, agentMemory.agentId), displayPath: agentDreamsDisplayPath(agentMemory.agentId) },
  ];
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    log.warn(`Failed to read agent memory directory ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    entries = [];
  }

  for (const entry of entries) {
    /*
    FNXC:MemoryBudget 2026-11-20-11:25 (RUFU-665):
    Daily notes and cold-tier archives. An agent's retired sections are in `ARCHIVE-*.md` beside its
    MEMORY.md, and this listing is what its own `fn_memory_search` walks — a retired note that is absent
    here is not "out of context but still searchable", it is simply gone to the author. The read lane's
    path guard (`resolveAgentMemoryPath`) accepts the same shape and the write lane's does not, which is
    the asymmetry the core file API enforces too: the cold tier is reachable, never rewritable.
    */
    if (!DAILY_AGENT_MEMORY_RE.test(entry) && !isArchiveMemoryFileName(entry)) continue;
    const absPath = join(dir, entry);
    const fileStat = await stat(absPath);
    if (fileStat.isFile()) {
      files.push({
        absPath,
        displayPath: `${AGENT_MEMORY_ROOT}/${sanitizeAgentMemoryId(agentMemory.agentId)}/${entry}`,
      });
    }
  }
  return files;
}

/*
FNXC:MemoryQueryTerms 2026-11-19-04:35 (RUFU-1012):
The scorer used to be `query.toLowerCase().split(/[^a-z0-9_-]+/i)` plus
`normalized.includes(term)`. Measured consequences: `"zlucovanie dlhodobej pamäte"` became
[pam, te] and `"pamätaj systémove pravidlo"` became [pam, taj, syst, move, pravidlo], and the
substring test let those fragments score — `syst` inside "system", `te` inside "route"/"delete"/
"template". One accidental substring earned a point, and one point was enough to put a wholly
irrelevant 12-line block at the top of the result. Relevance now comes from the shared core
helper: a word is a Unicode word, and a match is set membership over words. The `score === 0`
filter stays as the relevance door. The cross-scope offset beside it WAS `+ 1000` and is now
`AGENT_MEMORY_SCOPE_TIEBREAK` (RUFU-665): this scorer returns a distinct-word count, so a flat 1000 made
the agent's own note win every ranking regardless of what it said.
*/
function scoreAgentMemorySnippet(snippet: string, query: string): number {
  return countMemoryTermMatches(snippet, deriveMemoryQueryTerms(query));
}

/**
 * Does either memory scope in reach hold any content at all?
 *
 * FNXC:MemoryEmptyReason 2026-11-19-05:15 (RUFU-1012):
 * This is what lets `fn_memory_search` say "nothing was written" instead of guessing from an empty
 * result set. Two rules keep the claim honest: a blank/whitespace file is not content, and an
 * inventory that cannot be read answers TRUE — reporting an empty store the tool could not actually
 * read would be the same lie the reason codes exist to remove (RUFU-994's Stash 401 looked exactly
 * like an empty memory store). Agent memory is checked after the sync every search already performs,
 * so its scaffold heading counts as content and the code stays conservative.
 */
async function hasAnyMemoryContent(rootDir: string, agentMemory?: AgentMemoryContext): Promise<boolean> {
  if (await hasProjectMemoryContent(rootDir)) return true;
  if (!agentMemory?.agentId) return false;
  try {
    for (const file of await listAgentMemoryFiles(rootDir, agentMemory)) {
      const content = await readFile(file.absPath, "utf-8");
      if (content.trim().length > 0) return true;
    }
    return false;
  } catch {
    return true;
  }
}

async function searchAgentMemoryFile(rootDir: string, agentMemory: AgentMemoryContext, query: string, limit: number): Promise<MemorySearchHit[]> {
  const displayPath = await syncAgentMemoryFile(rootDir, agentMemory);
  if (!displayPath) {
    return [];
  }

  const results: MemorySearchHit[] = [];
  for (const file of await listAgentMemoryFiles(rootDir, agentMemory)) {
    const content = await readFile(file.absPath, "utf-8");
    const lines = content.split("\n");
    /*
    FNXC:MemoryWindowGeometry 2026-11-19-04:35 (RUFU-1012):
    The walk advanced by 8 lines on a 12-line window, so neighbouring windows shared 4 lines and
    ONE result set legitimately carried `97-108` next to `105-116`; half of the agent's slots were
    near-duplicates of the other half. Stride == window is now the shared constant, so the file is
    tiled, not overlapped. The window WIDTH, the 1200-char snippet cap, the limit clamp and the
    document-order return (no sort — ranking is RUFU-665's surface) are all deliberately unchanged.
    */
    for (let index = 0; index < lines.length; index += MEMORY_SNIPPET_STRIDE_LINES) {
      const chunk = lines.slice(index, index + MEMORY_SNIPPET_WINDOW_LINES).join("\n").trim();
      if (!chunk) continue;
      const score = scoreAgentMemorySnippet(chunk, query);
      if (score === 0) continue;
      results.push({
        path: file.displayPath,
        lineStart: index + 1,
        lineEnd: Math.min(index + MEMORY_SNIPPET_WINDOW_LINES, lines.length),
        // FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822): the 1200-char cap is unchanged
        // (RUFU-1012 pinned it deliberately), but the cut now announces the omitted count and the
        // retrieval path inside the same budget instead of ending silently.
        snippet: clampMemoryExcerpt(chunk, 1200).text,
        score: score + AGENT_MEMORY_SCOPE_TIEBREAK,
        backend: "agent-memory",
      });
    }
  }
  return results.slice(0, limit);
}

async function refreshAgentMemoryQmdIndex(rootDir: string, agentMemory: AgentMemoryContext): Promise<void> {
  if (shouldSkipBackgroundQmdRefresh()) {
    return;
  }
  await syncAgentMemoryFile(rootDir, agentMemory);
  const key = `${rootDir}:${agentMemory.agentId}`;
  const now = Date.now();
  const current = agentQmdRefreshState.get(key);
  if (current?.inFlight) {
    return current.inFlight;
  }
  if (current && now - current.lastStartedAt < AGENT_QMD_REFRESH_INTERVAL_MS) {
    return;
  }

  const promise = (async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    try {
      await execFileAsync("qmd", buildQmdAgentMemoryCollectionAddArgs(rootDir, agentMemory.agentId), {
        cwd: rootDir,
        timeout: 4000,
        maxBuffer: 512 * 1024,
      });
    } catch (error: unknown) {
      /*
      FNXC:MemoryIndexTruth 2026-11-24-21:16 (RUFU-927):
      The agent-memory twin of the project lane's registration tolerance, and the second of the two
      `/already exists|exists/i` sites RUFU-927 removes. Both lanes now ask ONE shared predicate what qmd
      actually said, so an agent-memory registration can no longer be judged by a looser rule than the
      project's. Agent-memory REPAIR stays out of scope here (the project lane owns that); only the
      matcher is shared, because a forked matcher is how the two lanes drifted apart in the first place.
      */
      const detail = [error instanceof Error ? error.message : String(error), typeof error === "object" && error && "stderr" in error ? String((error as { stderr?: unknown }).stderr ?? "") : ""]
        .filter(Boolean)
        .join("\n");
      if (!fusionCore.isQmdCollectionAlreadyExistsMessage(detail)) {
        throw error;
      }
    }
    await execFileAsync("qmd", ["update"], { cwd: rootDir, timeout: 30_000, maxBuffer: 1024 * 1024 });
    await execFileAsync("qmd", ["embed"], { cwd: rootDir, timeout: 120_000, maxBuffer: 1024 * 1024 });
  })();

  agentQmdRefreshState.set(key, { lastStartedAt: now, inFlight: promise });
  try {
    await promise;
  } finally {
    const latest = agentQmdRefreshState.get(key);
    if (latest?.inFlight === promise) {
      agentQmdRefreshState.set(key, { lastStartedAt: latest.lastStartedAt });
    }
  }
}

function normalizeQmdAgentMemoryResultPath(rootDir: string, agentId: string, rawPath: unknown): string {
  const fallbackPath = agentMemoryDisplayPath(agentId);
  const original = String(rawPath ?? "").trim();
  if (!original) {
    return fallbackPath;
  }

  let candidate = original.replace(/\\/g, "/");
  const uriMatch = candidate.match(/^qmd:\/\/[^/]+\/(.+)$/i);
  if (uriMatch?.[1]) {
    candidate = uriMatch[1];
  }

  candidate = candidate.split("?")[0]?.split("#")[0] ?? "";
  candidate = candidate.replace(/^\.\/+/, "");

  const normalizedAgentId = sanitizeAgentMemoryId(agentId);
  const agentPrefix = `${AGENT_MEMORY_ROOT}/${normalizedAgentId}/`;
  if (candidate.startsWith(agentPrefix)) {
    return resolveAgentMemoryPath(rootDir, agentId, candidate)?.displayPath ?? fallbackPath;
  }

  const workspacePath = resolve(agentMemoryDirectory(rootDir, agentId)).replace(/\\/g, "/");
  const candidateAbs = resolve(rootDir, candidate).replace(/\\/g, "/");
  const relToWorkspace = relative(workspacePath, candidateAbs).replace(/\\/g, "/");
  if (relToWorkspace && !relToWorkspace.startsWith("..") && !relToWorkspace.includes("/../")) {
    const maybeDisplayPath = `${agentPrefix}${relToWorkspace}`;
    return resolveAgentMemoryPath(rootDir, agentId, maybeDisplayPath)?.displayPath ?? fallbackPath;
  }

  const filename = candidate.split("/").pop() ?? "";
  if (filename.toLowerCase() === AGENT_MEMORY_FILENAME.toLowerCase()) {
    return agentMemoryDisplayPath(agentId);
  }
  if (filename.toLowerCase() === AGENT_DREAMS_FILENAME.toLowerCase()) {
    return agentDreamsDisplayPath(agentId);
  }
  if (DAILY_AGENT_MEMORY_RE.test(filename)) {
    return `${agentPrefix}${filename}`;
  }
  // FNXC:MemoryBudget 2026-11-20-11:25 (RUFU-665): an indexed cold-tier hit resolves to the same display
  // path the file lane publishes, or a retired note is findable and unreadable.
  if (isArchiveMemoryFileName(filename)) {
    return `${agentPrefix}${filename}`;
  }

  return fallbackPath;
}

async function searchAgentMemoryWithQmd(rootDir: string, agentMemory: AgentMemoryContext, query: string, limit: number): Promise<MemorySearchHit[]> {
  if (shouldSkipBackgroundQmdRefresh()) {
    return searchAgentMemoryFile(rootDir, agentMemory, query, limit);
  }
  try {
    await refreshAgentMemoryQmdIndex(rootDir, agentMemory);
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const { stdout } = await execFileAsync("qmd", buildQmdAgentMemorySearchArgs(rootDir, agentMemory.agentId, query, limit), {
      cwd: rootDir,
      timeout: 4000,
      maxBuffer: 1024 * 1024,
    });
    const parsed = JSON.parse(stdout);
    const rawResults = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.results) ? parsed.results : [];
    /*
    FNXC:MemoryWindowGeometry 2026-11-19-04:35 (RUFU-1012):
    These windows are authored by the external `qmd` binary, so this lane cannot choose a
    non-overlapping stride the way the file walk does — it has to drop what came back. The guard
    runs BEFORE the limit is applied (it used to slice first), because the defect is that one
    result set spends two slots on the same text: dropping after the slice would keep spending
    them and just return fewer rows. The scope offset beside it is RUFU-665's
    `AGENT_MEMORY_SCOPE_TIEBREAK`, not the old `+ 1000`.
    */
    const mapped: MemorySearchHit[] = rawResults.map((result: Record<string, unknown>) => {
      const rawPath = result.path ?? result.file;
      return {
        path: normalizeQmdAgentMemoryResultPath(rootDir, agentMemory.agentId, rawPath),
        lineStart: Number(result.lineStart ?? result.startLine ?? 1),
        lineEnd: Number(result.lineEnd ?? result.endLine ?? result.startLine ?? 1),
        // FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822): same 1200-char cap, self-announcing cut.
        snippet: clampMemoryExcerpt(String(result.snippet ?? result.text ?? result.content ?? ""), 1200).text,
        score: Number(result.score ?? 1) + AGENT_MEMORY_SCOPE_TIEBREAK,
        backend: "qmd-agent-memory",
      };
    }).filter((result: MemorySearchHit) => result.snippet.trim().length > 0);
    return dropLineOverlappingMemoryHits(mapped).slice(0, limit);
  } catch (err) {
    log.warn(
      `QMD agent memory search failed for agent ${agentMemory.agentId}, falling back to file search: ${err instanceof Error ? err.message : String(err)}`,
    );
    return searchAgentMemoryFile(rootDir, agentMemory, query, limit);
  }
}

function resolveAgentMemoryPath(rootDir: string, agentId: string, path: string): { absPath: string; displayPath: string } | null {
  const safeAgentId = sanitizeAgentMemoryId(agentId);
  const prefix = `${AGENT_MEMORY_ROOT}/${safeAgentId}/`;
  if (!path.startsWith(prefix)) {
    return null;
  }
  const filename = path.slice(prefix.length);
  if (
    filename !== AGENT_MEMORY_FILENAME
    && filename !== AGENT_DREAMS_FILENAME
    && !DAILY_AGENT_MEMORY_RE.test(filename)
    // FNXC:MemoryBudget 2026-11-20-11:25 (RUFU-665): the read lane accepts the cold tier; see
    // `listAgentMemoryFiles` for why a retired note must stay reachable by its author.
    && !isArchiveMemoryFileName(filename)
  ) {
    return null;
  }
  return {
    absPath: join(agentMemoryDirectory(rootDir, agentId), filename),
    displayPath: `${prefix}${filename}`,
  };
}

/*
FNXC:MemoryWindowContract 2026-12-16-06:48 (RUFU-1346):
The agent lane adopts the published window instead of enforcing a rival one. The old private default (40)
and clamp (200) contradicted the `default: 120, max: 400` description this same tool published, so an
above-cap ask was served a silent excerpt. `resolveMemoryWindow` (core-owned) settles the count, the
local literals are gone, and the resolution fields ride the result so the renderer can announce a clamp.
*/
async function getAgentMemoryWindow(rootDir: string, agentMemory: AgentMemoryContext, path: string, startLine = 1, lineCount?: number) {
  const resolved = resolveAgentMemoryPath(rootDir, agentMemory.agentId, path);
  if (!resolved) {
    return null;
  }
  await syncAgentMemoryFile(rootDir, agentMemory);
  const content = await readFile(resolved.absPath, "utf-8");
  const lines = content.split("\n");
  const start = Math.max(1, Math.floor(startLine));
  const window = resolveMemoryWindow(lineCount);
  const startIndex = Math.min(start - 1, lines.length);
  const endIndex = Math.min(startIndex + window.effectiveLines, lines.length);
  return {
    path: resolved.displayPath,
    content: lines.slice(startIndex, endIndex).join("\n"),
    startLine: start,
    endLine: endIndex,
    totalLines: lines.length,
    backend: "agent-memory",
    ...(window.requestedLines !== undefined ? { requestedLines: window.requestedLines } : {}),
    effectiveLines: window.effectiveLines,
    ...(window.windowClamped ? { windowClamped: true } : {}),
  };
}

// ── Tool factory functions ────────────────────────────────────────────────

/**
 * FNXC:EphemeralAgentTaskCreation 2026-07-26-06:20:
 * When the project policy is `deny`, an ephemeral/runtime task-worker must not merely
 * be REFUSED at execute time — `fn_task_create` must not be registered for that session
 * at all, so the model never sees the tool in its tool list.
 *
 * Incident: an executing agent under a `deny` project fired five parallel `fn_task_create`
 * calls, reported them as timed out, retried them sequentially, and left ten tasks on a
 * board whose operator had switched follow-up creation off. An execute-time-only refusal
 * still invites the model to plan around the tool, burn turns retrying it, and — on any
 * lane where `callerIsEphemeral` fails to reach the factory — create the tasks anyway.
 * Suppressing registration makes the operator's Deny structural instead of advisory.
 *
 * `upon_validation` keeps the tool registered: that policy routes a proposal to the
 * operator mailbox and is a supported agent action, not a prohibition.
 */
export function isAgentTaskCreateToolAvailable(
  settings: Pick<Settings, "ephemeralAgentTaskCreationPolicy" | "ephemeralAgentsCanCreateTasks"> | undefined | null,
  callerIsEphemeral: boolean | undefined,
  lane: "task-execution" | "agent-session" = "agent-session",
): boolean {
  if (lane === "task-execution") return false;
  if (!callerIsEphemeral) return true;
  return fusionCore.resolveEphemeralTaskCreationPolicy(settings ?? {}) !== "deny";
}

/**
 * FNXC:EphemeralAgentTaskCreation 2026-07-26-07:40:
 * `fn_delegate_task` creates a task through the same `createAgentTask` primitive as
 * `fn_task_create`, so the follow-up-task policy must govern both or it governs neither.
 * Code review of the first Deny fix found the gap: the tool validated only that the TARGET
 * agent is non-ephemeral and never checked the CALLER, so under Deny an ephemeral worker
 * could enumerate agents and delegate unlimited tasks to any permanent one — reproducing the
 * ten-duplicate incident through a sibling tool name.
 *
 * Delegation is withheld under BOTH non-allow policies, which is stricter than the
 * `fn_task_create` rule. `upon_validation` means "an operator approves before work is filed";
 * delegation has no proposal channel of its own, so honoring it as an allow would launder a
 * create past the very validation the operator asked for. Under `upon_validation` the agent
 * still has the sanctioned path: `fn_task_create` remains registered and mails a proposal.
 */
export function isAgentDelegateTaskToolAvailable(
  settings: Pick<Settings, "ephemeralAgentTaskCreationPolicy" | "ephemeralAgentsCanCreateTasks"> | undefined | null,
  callerIsEphemeral: boolean | undefined,
  lane: "task-execution" | "agent-session" = "agent-session",
): boolean {
  if (lane === "task-execution") return false;
  if (!callerIsEphemeral) return true;
  return fusionCore.resolveEphemeralTaskCreationPolicy(settings ?? {}) === "allow";
}

type AgentTaskCreationOptions = {
  rootDir?: string;
  bypassDuplicateCheck?: boolean;
  acknowledgedDuplicates?: string[];
  /*
  FNXC:TaskOwnershipRead 2026-12-18-22:32 (RUFU-1096 remediation B4): the explicit opt-in that lets a
  duplicate-canonical routing overwrite an existing card's assignment even when the derived ownership
  answer names a current holder. Without it the shared re-bind guard refuses with the holder named.
  */
  takeOwnership?: boolean;
  /*
  FNXC:EphemeralAgentTaskCreation 2026-07-01-00:00:
  Set true when fn_task_create is registered for an ephemeral/runtime task-worker session (executor-FN-XXXX). The tool then honors the project `ephemeralAgentsCanCreateTasks` toggle and rejects creation when it is disabled. Permanent-agent sessions leave this unset and are never gated.
  */
  callerIsEphemeral?: boolean;
  messageStore?: MessageStore;
  sourceAgentId?: string;
  sourceTaskId?: string;
};

type MissionLineageReference = {
  missionId: string;
  sliceId: string;
  featureId: string;
  /** Defined features are admitted only to atomically claim their first task. */
  bootstrapDefinedFeature?: boolean;
};

/**
 * FNXC:MissionAdmission 2026-09-20-05:15:
 * Mission lineage is optional for every task-creation surface, including autonomous
 * no-task heartbeats. When supplied or inherited, the full approved chain is still
 * validated and recorded without stealing a feature's scalar taskId from its source
 * task. Missing lineage returns null so ordinary intake omits mission fields.
 */
async function resolveApprovedMissionLineage(
  store: TaskStore,
  requested: { mission_id: string; slice_id: string; feature_id: string } | undefined,
  sourceTaskId: string | undefined,
): Promise<MissionLineageReference | null | { error: string }> {
  const missionStore = store.getMissionStore?.();

  let requestedLineage = requested;
  if (!requestedLineage && sourceTaskId && missionStore) {
    const sourceFeature = await missionStore.getFeatureByTaskId(sourceTaskId);
    if (sourceFeature) {
      const sourceSlice = await missionStore.getSlice(sourceFeature.sliceId);
      const sourceMilestone = sourceSlice ? await missionStore.getMilestone(sourceSlice.milestoneId) : undefined;
      if (sourceSlice && sourceMilestone) {
        requestedLineage = {
          mission_id: sourceMilestone.missionId,
          slice_id: sourceSlice.id,
          feature_id: sourceFeature.id,
        };
      }
    }
  }
  if (!requestedLineage) return null;
  if (!missionStore) return { error: "Mission lineage is unavailable; no task was created." };

  const [feature, slice, mission] = await Promise.all([
    missionStore.getFeature(requestedLineage.feature_id),
    missionStore.getSlice(requestedLineage.slice_id),
    missionStore.getMission(requestedLineage.mission_id),
  ]);
  const milestone = slice ? await missionStore.getMilestone(slice.milestoneId) : undefined;
  if (!feature || !slice || !milestone || !mission
    || feature.sliceId !== slice.id || milestone.missionId !== mission.id) {
    return { error: "mission_lineage must name one valid Feature → Slice → Milestone → Mission chain; no task was created." };
  }
  const approval = fusionCore.evaluateMissionLineageApproval({
    feature, slice, milestone, mission, task: {}, planApprovalRequired: false,
  });
  /*
  FNXC:MissionAdmission 2026-07-23-12:00:
  A hand-authored defined Feature has no first task to link, so scheduler-only
  approval would dead-end task creation. Admit it solely as a bootstrap claim;
  symbol-lock admission remains triaged/in-progress in the core predicate.
  */
  if (!approval.approved) {
    if (approval.reason === "feature-not-implementable" && feature.status === "defined" && !feature.taskId) {
      return { missionId: mission.id, sliceId: slice.id, featureId: feature.id, bootstrapDefinedFeature: true };
    }
    return { error: `Mission lineage is not approved (${approval.reason}); no task was created.` };
  }
  return { missionId: mission.id, sliceId: slice.id, featureId: feature.id };
}

type DefinedFeatureBootstrapStore = {
  claimDefinedFeatureTaskInTransaction: (tx: DbTransaction, input: { featureId: string; taskId: string; missionId: string; sliceId: string; archivedLanes: ReadonlySet<string> }) => Promise<unknown>;
  claimDefinedFeatureTask: (input: { featureId: string; taskId: string; missionId: string; sliceId: string }) => Promise<unknown>;
  deleteDefinedFeatureBootstrapDuplicate: (input: { featureId: string; taskId: string; duplicateTaskId: string }) => Promise<void>;
};

type AgentTaskInputWithBootstrap = TaskCreateInput & {
  afterTaskInsert?: (tx: DbTransaction, task: Task) => Promise<void>;
  validateDuplicateCanonical?: (task: Task) => Promise<void>;
  skipSameAgentDuplicateIntake?: boolean;
  preflightSameAgentDuplicate?: boolean;
  reconcileCreatedDuplicate?: (duplicate: Task, created: Task) => Promise<void>;
};

async function definedFeatureBootstrapInput(store: TaskStore, lineage: MissionLineageReference | null, _workflowId?: string): Promise<Pick<AgentTaskInputWithBootstrap, "afterTaskInsert" | "validateDuplicateCanonical" | "skipSameAgentDuplicateIntake" | "preflightSameAgentDuplicate" | "reconcileCreatedDuplicate">> {
  if (!lineage?.bootstrapDefinedFeature) return {};
  const missionStore = store.getMissionStore() as Partial<DefinedFeatureBootstrapStore>;
  if (!missionStore.claimDefinedFeatureTaskInTransaction || !missionStore.claimDefinedFeatureTask || !missionStore.deleteDefinedFeatureBootstrapDuplicate) {
    throw new Error("Defined-feature bootstrap requires the PostgreSQL mission store; no task was created.");
  }
  /*
  FNXC:MissionAdmission 2026-10-08-04:35 (RUFU-319) / RUFU-564 2026-11-21-21:21:
  The `origin-sync 2026-10-05` merge (9ecab8cae6) kept upstream FN-9402's resolution while taking the
  fork's constant for its ANSWER. That constant (`ARCHIVED_SENTINEL_LANES`) is deleted, so the answer is
  resolved here again: `resolveArchivedLanes` reads the project's workflow definitions, not a per-task IR,
  so the connection it borrows is one vocabulary read for the whole call — and it is still taken BEFORE
  `afterTaskInsert` opens its transaction, which is the ordering FN-9402's note protects.
  The `_workflowId` parameter stays on the signature because callers still pass the selection and
  `args: "after-used"` makes a plainly-named unused trailing parameter an error.
  */
  const resolvedArchivedLanes = await fusionCore.resolveArchivedLanes(store);
  const archivedLanes = resolvedArchivedLanes ?? new Set<string>(fusionCore.LEGACY_COLUMN_IDS_BY_ROLE.archived ?? ["archived"]);
  const claim = (taskId: string) => ({ featureId: lineage.featureId, taskId, missionId: lineage.missionId, sliceId: lineage.sliceId });
  return {
    /*
    FNXC:MissionAdmission 2026-07-23-15:30:
    The first defined-feature task and feature promotion are one PostgreSQL
    transaction. Do not replace this hook with create-then-link compensation:
    a failed claim must roll back the task row before any task is observable.
    */
    afterTaskInsert: async (tx, task) => { await missionStore.claimDefinedFeatureTaskInTransaction!(tx, { ...claim(task.id), archivedLanes }); },
    validateDuplicateCanonical: async (task) => { await missionStore.claimDefinedFeatureTask!(claim(task.id)); },
    /*
    FNXC:MissionAdmission 2026-07-23-20:00:
    The ordinary same-agent intake runs after task-row commit and could delete
    feature.taskId. Suppress only that path; deterministic reconciliation below
    retains the claimed task and atomically soft-deletes a late competing duplicate.
    */
    skipSameAgentDuplicateIntake: true,
    preflightSameAgentDuplicate: true,
    reconcileCreatedDuplicate: async (duplicate, created) => {
      await missionStore.deleteDefinedFeatureBootstrapDuplicate!({
        featureId: lineage.featureId,
        taskId: created.id,
        duplicateTaskId: duplicate.id,
      });
    },
  };
}

/*
FNXC:AgentRouting 2026-07-29-00:00:
FN-8207 requires deterministic-duplicate canonical tasks to honor an explicit delegate's owner and todo-column request. Carry both mutations in the engine task-creation seam so every canonical return path is truthful without changing the shared core duplicate-guard API.
*/
async function findDefinedFeatureBootstrapDuplicate(
  store: TaskStore,
  input: TaskCreateInput,
  sourceAgentId: string | undefined,
  sourceParentTaskId: string | undefined,
): Promise<Task | undefined> {
  if (!sourceAgentId && !sourceParentTaskId) return undefined;
  // FNXC:ListTasksExcludeLog 2026-10-12-16:20 (RUFU-615 tranche 4): this scan never reads task log or markers (no non-logger `.log` token in the file), so `slim` must not pay for hydrating the whole board's log. See list-tasks-slim-excludes-log.test.ts.
  const candidates = await store.listTasks({ slim: true, includeArchived: false, includeDeleted: true, excludeLog: true });
  const byId = new Map(candidates.map((task) => [task.id, task]));
  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-10:05 (batch-engine tail):
  Resolve terminal columns ahead of the synchronous `flatMap`, which cannot await. The query excludes
  historical snapshots but includes soft-deleted rows so the explicit `deletedAt` guard below preserves
  the no-resurrection boundary without treating deleted work as a canonical duplicate.
  */
  const isTerminalCandidate = await resolveTerminalColumnsForTasks(store, candidates);
  const matches = findSameAgentDuplicates({
    title: input.title,
    description: input.description,
    sourceParentTaskId,
  }, candidates.flatMap((task) => {
    const createdAt = Date.parse(task.createdAt);
    /*
    FNXC:MissionAdmission 2026-07-23-21:10:
    Defined-feature retry preflight follows the normal duplicate guard's live
    task boundary. Completed or soft-deleted siblings cannot become bootstrap
    canonicals because `claimDefinedFeatureTask` accepts only live work.
    */
    if (Number.isNaN(createdAt) || task.deletedAt || isTerminalCandidate(task)) return [];
    return [{
      id: task.id,
      title: task.title ?? "",
      description: task.description,
      column: task.column,
      createdAt,
      sourceAgentId: task.sourceAgentId ?? null,
      sourceParentTaskId: task.sourceParentTaskId ?? null,
    }];
  }), { sourceAgentId: sourceAgentId ?? null });
  return matches[0] ? byId.get(matches[0].id) : undefined;
}

async function resolveDelegationReadyColumn(
  store: TaskStore,
  workflowId?: string,
): Promise<string> {
  /*
  FNXC:AgentDelegation 2026-08-01-23:36:
  Delegation promises immediate heartbeat eligibility, so it targets the workflow's hold/ready lane,
  not a manual intake lane. Resolve the selected workflow's trait-defined hold column first, then its
  entry column; the legacy `todo` fallback preserves delegation when workflow resolution is degraded.
  */
  try {
    const selectedWorkflowId = workflowId ?? (await store.getDefaultWorkflowId()) ?? fusionCore.DEFAULT_WORKFLOW_ID;
    const ir = await fusionCore.resolveWorkflowIrById(store, selectedWorkflowId);
    return fusionCore.columnsWithFlag(ir, "hold")[0]
      ?? fusionCore.resolveEntryColumnId(ir)
      ?? "todo";
  } catch {
    return "todo";
  }
}

/*
FNXC:TaskOwnershipRead 2026-12-18-22:32 (RUFU-1096 code-review remediation B4):
The duplicate-canonical routing path used to overwrite `assignedAgentId` on an EXISTING canonical card
with no ownership check at all — `fn_delegate_task` (and the pi `fn_task_create` assignee path, which
also reaches `createAgentTask`) could silently re-bind a card another agent or lane holds. The guard
below runs the SAME shared core decision as `fn_task_assign` and the pi `fn_task_update` guard: a
canonical whose derived ownership names another durable holder, a checkout lease, a live lane, or an
unanswerable (`unknown`) read refuses the overwrite with a typed error naming the holders, unless the
caller explicitly passed `takeOwnership`. The typed error lets each tool lane convert the refusal into
its own `ERROR:` result shape instead of crashing.
*/
export class TaskOwnershipRebindRefusedError extends Error {
  readonly code = "task-ownership-rebind-refused" as const;
  constructor(
    public readonly taskId: string,
    public readonly sentence: string,
  ) {
    super(sentence);
    this.name = "TaskOwnershipRebindRefusedError";
  }
}

async function carryCanonicalTaskRouting(
  store: TaskStore,
  canonical: Task,
  input: TaskCreateInput,
  options?: Pick<AgentTaskCreationOptions, "takeOwnership">,
): Promise<Task> {
  // Task creation without an explicit assignee must not mutate an existing duplicate.
  if (input.assignedAgentId === undefined) return canonical;

  let task = canonical;
  if (input.assignedAgentId !== canonical.assignedAgentId) {
    /*
    FNXC:TaskOwnershipRead 2026-12-18-22:32 (RUFU-1096 remediation B4): before overwriting the
    canonical's assignment, derive who holds it (with the single-card enrichment) and refuse through
    the shared decision unless the caller declared takeOwnership. A planner-scratch canonical
    (branch + worktree, no execution stamp) answers unassigned and is re-routed exactly as before.
    */
    const ownershipInput = taskOwnershipInputForTask(canonical);
    const enrichment = await readTaskOwnershipEnrichment(store, canonical.id);
    const ownership = fusionCore.deriveTaskOwnership(ownershipInput, { enrichment });
    const decision = fusionCore.decideTaskOwnershipRebind(ownershipInput, ownership, input.assignedAgentId);
    if (decision.refused && options?.takeOwnership !== true) {
      throw new TaskOwnershipRebindRefusedError(
        canonical.id,
        fusionCore.formatTaskOwnershipRebindRefusal(canonical.id, ownershipInput, decision, input.assignedAgentId),
      );
    }
    task = await store.updateTask(canonical.id, { assignedAgentId: input.assignedAgentId });
  }
  if (input.column !== undefined && input.column !== task.column) {
    task = await store.moveTask(task.id, input.column);
  }
  return task;
}


/*
FNXC:WorkflowResolvedColumns 2026-07-30-23:05 (batch-engine — the agent tools listed finished cards as active):
`fn_task_list` describes itself as listing active tasks, and `fn_task_search` offers `includeDone: false`. Both filtered with `task.column !== "done"`, so on a board whose Complete lane
is renamed a FINISHED card came back as active — to an AGENT, which then reasons and acts on it as
outstanding work. `includeArchived: false` is handled by the query, but "done" was only ever a TS predicate.

MEMBERSHIP over every Complete column, unioned with the legacy Done fallback: `resolveWorkflowIrForTask`
returns the BUILT-IN IR for a missing or corrupt workflow rather than throwing, so without the union a
degraded renamed board would resolve a terminal set that excludes its own terminal lane and the filter
would go inert.

ONE CACHE per call, so a list spanning three workflows reads three IRs rather than one per task.
*/

/*
FNXC:BoardReadPerCardCost 2026-12-05-14:49 (RUFU-803 — the resolver WAS the N+1):
The loop above resolves one workflow per card, and until this change it passed only the IR cache into
`resolveWorkflowIrForTask`. The third argument is keyed by WORKFLOW id, so it never answers the
SELECTION lookup, and with no fourth argument the resolver fell through to
`readSelectionWithCoalescing` — one SELECT per card, awaited serially, each one behind the 16-slot
`SELECTION_READ_CONCURRENCY` semaphore with no timeout. At ~400 non-archived cards that single stage
measured 960 595 / 1 068 189 / 1 485 897 ms of `fn_task_list` wall time (RUFU-799 rev3).

The fix is the batch primitive RUFU-312 landed for exactly this shape: ONE
`prefetchWorkflowSelections` for the whole pass into a caller-visible `WorkflowSelectionCache`, then
the same loop, now answered from that warm cache. `O(workflows)` definition reads stay; the selection
reads stop scaling with cards. `resolveWorkflowIrForTask` still receives the selection cache, so an id
the batch could not return is remembered as absent rather than re-read.

NOT WEAKENED, deliberately: the `"done"` legacy-fallback union, the `complete`-flag membership union,
and the `catch { degraded: Done only }` branch are byte-identical. A batch that throws leaves the cache
untouched, so every card falls back to exactly the pre-existing path — the filter degrades, it never
goes inert. Speed is not worth an agent seeing finished work as outstanding.

The tallies are OUTPUT, not behaviour: a caller that passes none is unaffected, and every pre-existing
call site keeps its old shape because both caches are allocated locally when absent.
*/
export interface BoardTerminalResolutionOptions {
  /** Pass-scoped selection cache. Allocated locally when absent, so a caller may share one across stages. */
  selectionCache?: WorkflowSelectionCache;
  /** Additive tally of the selection reads this resolution performed (`{ batched, singles }`). */
  selectionReadTally?: WorkflowSelectionReadTally;
  /** Additive tally of the workflow-DEFINITION reads, which scale with workflow count by design. */
  definitionReadTally?: WorkflowDefinitionReadTally;
}

export async function resolveTerminalColumnsForTasks(
  store: TaskStore,
  tasks: readonly Task[],
  options?: BoardTerminalResolutionOptions,
): Promise<(task: Task) => boolean> {
  const cache = new Map<string, Awaited<ReturnType<typeof fusionCore.resolveWorkflowIrForTask>>>();
  const terminalByTaskId = new Map<string, ReadonlySet<string>>();
  const selectionCache = options?.selectionCache ?? new Map<string, WorkflowSelection>();
  /*
  FNXC:BoardReadPerCardCost 2026-12-05-14:49 (RUFU-803):
  Exactly one batched selection read per resolution pass. A store without `getTaskWorkflowSelectionsAsync`
  is reported by the primitive as `singles`, which is honest: the loop below then really does issue one
  read per card, and the tally is what `hold-release.ts` insists on — counted reads, never cache length.
  */
  const selectionReads = await fusionCore.prefetchWorkflowSelections(
    store,
    tasks.map((task) => task.id),
    selectionCache,
  );
  if (options?.selectionReadTally) {
    options.selectionReadTally.batched += selectionReads.batched;
    options.selectionReadTally.singles += selectionReads.singles;
  }
  for (const task of tasks) {
    if (terminalByTaskId.has(task.id)) continue;
    const columns = new Set<string>(["done"]);
    try {
      const ir = await fusionCore.resolveWorkflowIrForTask(store, task.id, cache, selectionCache, options?.definitionReadTally);
      if (ir) {
        for (const id of fusionCore.columnsWithFlag(ir, "complete")) columns.add(id);
      }
    } catch { /* degraded: Done only */ }
    terminalByTaskId.set(task.id, columns);
  }
  return (task: Task) => terminalByTaskId.get(task.id)?.has(task.column) === true;
}

/**
 * RUFU-864 (Ruling A): the refusal code a create seam raises when a caller supplied a `title` that
 * carries no characters. Every agent-reachable lane matches on this code to turn the shared core
 * sentence into its own result shape, so the words come from one place (`describeCreateTaskTitleRejection`)
 * while the transport stays per-lane. Mirrors the `SELF_DEFEATING_DEPENDENCY` convention.
 */
export const TASK_TITLE_BLANK_CODE = "TASK_TITLE_BLANK";

export async function createAgentTask(
  store: TaskStore,
  input: TaskCreateInput,
  options?: AgentTaskCreationOptions,
): Promise<{ task: Awaited<ReturnType<TaskStore["createTask"]>>; wasDuplicate: boolean }> {
  /*
  FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307):
  One guard for every agent-reachable CREATE route, placed here because this function is the single
  chokepoint behind engine `fn_task_create`, engine `fn_delegate_task`, triage's planner-side create, and
  the CLI's `fn_task_create` (which imports this function from `@fusion/engine`). Measured defect: a model
  wrote `U+521B U+5EFA` over the stem of a Slovak verb in a card description and seven cards shipped it —
  the operator read half-replaced words directly on the board.

  BEFORE the duplicate guard and before any store write, so a refused create leaves nothing behind: the
  duplicate lock, the reservation, and the row are all downstream of this line. Throwing the typed error
  rather than returning a string is what lets the CLI route — which reaches this function across a package
  boundary and owns a different result shape — catch exactly this type; every engine lane converts it to
  its own `ERROR:` tool text at its own call site.
  */
  if (input.title !== undefined) assertAgentTextAllowed("title", input.title);
  assertAgentTextAllowed("description", input.description);

  /*
  FNXC:TaskTitleCreationFloor 2026-11-25-16:35 (RUFU-864):
  Same placement argument as the charset guard above - this function is the single chokepoint behind
  engine `fn_task_create`, `fn_delegate_task`, triage's planner-side create, and the CLI's create - and
  RULING A applies identically here: an ABSENT title is legal and the store's create floor names the
  row, a title that is present but carries no characters is the agent reaching for the naming
  parameter and sending nothing, so nothing is written and the caller is told.

  Before this, both tool handlers did `params.title?.trim() ? { title } : {}`, which silently DISCARDED
  a blank title: the agent's call looked accepted while the card got its name from its description. The
  handlers now forward a string title verbatim so this guard can refuse it. Thrown (not returned) with
  `code: "TASK_TITLE_BLANK"` for the same reason the charset error is thrown: each lane owns its own
  result shape and converts this to its `ERROR:` tool text at its own call site, and the refusal runs
  before the duplicate lock and the ID reservation, so a refused create leaves no reservation behind.
  */
  const blankTitleRejection = describeCreateTaskTitleRejection(input.title);
  if (blankTitleRejection) {
    const refusal = new Error(blankTitleRejection) as Error & { code?: string };
    refusal.code = TASK_TITLE_BLANK_CODE;
    throw refusal;
  }

  const validateDuplicateCanonical = (input as AgentTaskInputWithBootstrap).validateDuplicateCanonical;
  const settings = typeof (store as { getSettings?: unknown }).getSettings === "function"
    ? await store.getSettings()
    : {} as Settings;
  const rootDir = options?.rootDir;
  const sourceParentTaskId = (input.source?.sourceParentTaskId ?? options?.sourceTaskId)?.trim().toUpperCase();
  const sourceAgentId = input.source?.sourceAgentId ?? options?.sourceAgentId;
  const crossParentDiagnosticClaim = options?.bypassDuplicateCheck === true
    ? null
    : computeCrossParentDiagnosticClaim({ title: input.title, description: input.description });
  const crossParentDiagnosticClaimId = crossParentDiagnosticClaim?.id ?? null;
  const duplicateLockScope = crossParentDiagnosticClaimId
    ? store.getRootDir?.() ?? rootDir ?? "agent-tools"
    : rootDir ?? store.getRootDir?.() ?? "agent-tools";
  const effectiveSource = input.source || sourceParentTaskId || sourceAgentId
    ? {
        sourceType: input.source?.sourceType ?? "api" as const,
        ...input.source,
        sourceAgentId,
        sourceParentTaskId,
      }
    : undefined;
  const guard = await runDeterministicDuplicateGuard(store, {
    title: input.title,
    description: input.description,
  }, {
    lockScope: duplicateLockScope,
    bypass: options?.bypassDuplicateCheck === true,
    acknowledgedDuplicates: options?.acknowledgedDuplicates,
    serializationKey: crossParentDiagnosticClaimId ?? (sourceParentTaskId ? `parent:${sourceParentTaskId}` : undefined),
    sourceParentTaskId: crossParentDiagnosticClaimId ? null : sourceParentTaskId,
    logger: log,
  });

  try {
    if (guard.action === "duplicate" && guard.existing) {
      await validateDuplicateCanonical?.(guard.existing);
      return {
        task: await carryCanonicalTaskRouting(store, guard.existing, input, options),
        wasDuplicate: true,
      };
    }

    if (crossParentDiagnosticClaim) {
      try {
        const acknowledged = new Set(options?.acknowledgedDuplicates ?? []);
        const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
        const searched = await store.searchTasks(crossParentDiagnosticClaim.searchTerm, {
          slim: true,
          includeArchived: false,
        });
        /*
        FNXC:WorkflowResolvedColumns 2026-07-30-10:05 (batch-engine tail):
        On a renamed complete lane a FINISHED diagnostic card passed this filter, so the dedup guard
        adopted it as canonical and returned `wasDuplicate: true` — silently absorbing new diagnostic
        work into a task nobody is working on. Same shape as the eval-followup dedup defect.
        */
        const isTerminalCandidate = await resolveTerminalColumnsForTasks(store, searched);
        const candidates = searched
          .filter((candidate) => !isTerminalCandidate(candidate))
          .filter((candidate) => Date.parse(candidate.createdAt) >= cutoffMs)
          .filter((candidate) => !acknowledged.has(candidate.id))
          .filter((candidate) => computeCrossParentDiagnosticClaimId({
            title: candidate.title,
            description: candidate.description,
          }) === crossParentDiagnosticClaimId)
          .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
        const canonical = candidates[0];
        if (canonical) {
          await validateDuplicateCanonical?.(canonical);
          return { task: await carryCanonicalTaskRouting(store, canonical, input, options), wasDuplicate: true };
        }
      } catch (error) {
        log.warn("Cross-parent diagnostic duplicate pre-check failed; aborting creation", {
          crossParentDiagnosticClaimId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new Error("Unable to verify cross-parent diagnostic task uniqueness", { cause: error });
      }
    }

    if (sourceParentTaskId && options?.bypassDuplicateCheck !== true) {
      try {
        const acknowledged = new Set(options?.acknowledgedDuplicates ?? []);
        const candidates = await store.findRecentTasksBySourceParentTaskId(sourceParentTaskId);
        const isTerminalCandidate = await resolveTerminalColumnsForTasks(store, candidates);
        const matches = findSameAgentDuplicates({
          title: input.title,
          description: input.description,
          sourceParentTaskId,
        }, candidates.filter((candidate) => !isTerminalCandidate(candidate)).map((candidate) => ({
          id: candidate.id,
          title: candidate.title ?? "",
          description: candidate.description,
          column: candidate.column,
          createdAt: Date.parse(candidate.createdAt),
          sourceAgentId: candidate.sourceAgentId ?? null,
          sourceParentTaskId: candidate.sourceParentTaskId ?? null,
        })), { sourceAgentId: sourceAgentId ?? null });
        const match = matches.find((candidate) => !acknowledged.has(candidate.id));
        const canonical = match ? candidates.find((candidate) => candidate.id === match.id) : undefined;
        if (canonical) {
          await validateDuplicateCanonical?.(canonical);
          return { task: await carryCanonicalTaskRouting(store, canonical, input, options), wasDuplicate: true };
        }
      } catch (error) {
        log.warn("Parent-scoped task duplicate pre-check failed; aborting creation", {
          sourceParentTaskId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new Error(`Unable to verify parent-scoped task uniqueness for ${sourceParentTaskId}`, { cause: error });
      }
    }

    /*
    FNXC:MissionAdmission 2026-07-23-20:00:
    Probe same-agent duplicates before a defined Feature is claimed. The generic
    intake probe happens after commit and can archive feature.taskId; an existing
    canonical must already belong to this feature or creation fails with no new
    task, rather than silently repurposing unrelated work.
    */
    if ((input as AgentTaskInputWithBootstrap).preflightSameAgentDuplicate && validateDuplicateCanonical) {
      const duplicate = await findDefinedFeatureBootstrapDuplicate(store, input, sourceAgentId, sourceParentTaskId);
      if (duplicate) {
        await validateDuplicateCanonical(duplicate);
        return { task: await carryCanonicalTaskRouting(store, duplicate, input, options), wasDuplicate: true };
      }
    }

    const sourceMetadata = {
      ...(effectiveSource?.sourceMetadata ?? {}),
      ...(guard.fingerprint ? { contentFingerprint: guard.fingerprint } : {}),
      ...(crossParentDiagnosticClaimId ? { crossParentDiagnosticClaimId } : {}),
    };
    const nextSource = effectiveSource
      ? {
          ...effectiveSource,
          sourceMetadata: Object.keys(sourceMetadata).length > 0 ? sourceMetadata : undefined,
        }
      : undefined;

    const globalSettings =
      (await store.getGlobalSettingsStore?.()?.getSettings?.()) ?? {};
    const resolvedTracking = resolveTaskGithubTracking(
      { githubTracking: input.githubTracking },
      settings,
      globalSettings,
    );

    const shouldPrefillGithubTrackingEnabled =
      input.githubTracking?.enabled !== false && resolvedTracking.enabled;
    const createInput: TaskCreateInput = {
      ...input,
      proposalClaimId: input.proposalClaimId ?? (
        options?.bypassDuplicateCheck === true
          ? undefined
          : computeParentIntentClaimId({ title: input.title, description: input.description, sourceParentTaskId }) ?? undefined
      ),
      /*
      FNXC:TitleSummarization 2026-08-19-13:43:
      Agent-created tasks use the same project-scoped automatic title policy as every other
      create gateway. Do not inject summarize:true for untitled tasks; that flag is reserved for
      an explicit caller request.
      */
      source: nextSource,
      githubTracking: shouldPrefillGithubTrackingEnabled
        ? {
            ...(input.githubTracking ?? {}),
            enabled: true,
            ...(input.githubTracking?.repoOverride || !resolvedTracking.repo
              ? {}
              : { repoOverride: `${resolvedTracking.repo.owner}/${resolvedTracking.repo.repo}` }),
          }
        : input.githubTracking,
    };

    let proposalClaimConflict = false;
    const createdTask = await store.createTask(createInput, {
      settings,
      onProposalClaimConflict: () => { proposalClaimConflict = true; },
    });

    const reconcileCreatedDuplicate = (input as AgentTaskInputWithBootstrap).reconcileCreatedDuplicate;
    const reconcile = await reconcileDeterministicDuplicate(store, {
      createdTask,
      fingerprint: guard.fingerprint,
      sourceParentTaskId,
      logger: log,
      onDuplicate: reconcileCreatedDuplicate
        ? async (duplicate) => {
          await reconcileCreatedDuplicate(duplicate, createdTask);
          return "keep-created";
        }
        : undefined,
    });

    const wasDuplicate = proposalClaimConflict || reconcile.outcome === "removed" || reconcile.outcome === "kept-duplicate";
    const canonical = proposalClaimConflict
      ? await carryCanonicalTaskRouting(store, createdTask, input, options)
      : reconcile.outcome === "removed"
      ? await carryCanonicalTaskRouting(store, reconcile.canonical, input, options)
      : reconcile.canonical;
    /*
    FNXC:MissionAdmission 2026-07-23-17:20:
    A proposal-claim race and post-create reconciliation both select an existing
    canonical after createTask returns. Revalidate that canonical before reporting
    duplicate success so a defined feature cannot remain unlinked or claim an
    archived/unrelated loser.
    */
    if (wasDuplicate) await validateDuplicateCanonical?.(canonical);
    return { task: canonical, wasDuplicate };
  } finally {
    guard.releaseLock();
  }
}

/**
 * Create a `fn_task_create` tool that creates a new task in the selected-or-default
 * workflow's resolved intake column.
 *
 * @param store - TaskStore for task persistence
 * @returns ToolDefinition for the `fn_task_create` tool
 */
export function createTaskCreateTool(
  store: TaskStore,
  provenance?: { sourceType: SourceType; sourceAgentId?: string; sourceRunId?: string; sourceParentTaskId?: string },
  options?: AgentTaskCreationOptions,
): ToolDefinition {
  return {
    name: "fn_task_create",
    label: "Create Task",
    description:
      "Create a new task for out-of-scope work discovered during execution, or freeform " +
      "intake from chat. " +
      "The task enters the selected-or-default workflow's intake/planning column " +
      "where it will be specified by the AI (a custom workflow with a non-triage " +
      "intake column, e.g. Inbox, lands the card there instead and it stays inert " +
      "until released). " +
      "Before creating, scan existing open tasks for similar work — if an open task " +
      "already covers this, do not create a duplicate. " +
      "Optionally set dependencies (e.g., the new task depends on the current one, " +
      "or the current task should wait for the new one). " +
      "Optionally pass workflow_id to select a workflow at creation time; use " +
      "fn_workflow_list to discover valid IDs. " +
      "Pass title to name the card in your own words; omitted, the label is derived from the first " +
      "sentence of the description. " +
      "mission_lineage is optional on every surface; pass it only when linking to an " +
      "approved Feature → Slice → Mission. " +
      "When the defect is in Fusion itself, set platformDefect: the card is filed into the " +
      "operator-configured platform project automatically; do not work around a Fusion product " +
      "defect inside the consuming repo.",
    parameters: taskCreateParams,
    execute: async (_id: string, params: Static<typeof taskCreateParams>) => {
      try {
        /*
        FNXC:EphemeralAgentTaskCreation 2026-07-01-00:00:
        Ephemeral task-worker sessions may only create tasks when the project `ephemeralAgentsCanCreateTasks` toggle is on (default true). Fail-open on a settings read error so a store hiccup never blocks creation.
        */
        if (options?.callerIsEphemeral) {
          const settings = typeof (store as { getSettings?: unknown }).getSettings === "function"
            ? await store.getSettings().catch(() => ({} as Settings))
            : ({} as Settings);
          const policy = fusionCore.resolveEphemeralTaskCreationPolicy(settings as Settings);
          if (policy === "deny") {
            const message = "Ephemeral task-worker agents are not allowed to create tasks (ephemeral agent task creation is denied for this project).";
            return { content: [{ type: "text" as const, text: `ERROR: ${message}` }], details: { error: message, rule: "ephemeral-agents-cannot-create-tasks" }, isError: true };
          }
          if (policy === "upon_validation") {
            if (!options.messageStore) {
              const message = "Task proposal validation is configured but the mailbox is unavailable; no task was created.";
              return { content: [{ type: "text" as const, text: `ERROR: ${message}` }], details: { error: message, rule: "ephemeral-agents-cannot-create-tasks" }, isError: true };
            }
            /*
            FNXC:TaskTitleHygiene 2026-09-26-02:28 (RUFU-295): this operator-facing proposal line used the
            raw first line of the description, so a proposal raised from a markdown-first description read
            as the heading text. An explicit agent-supplied title wins; otherwise the shared derivation
            labels it, so the line the operator reviews matches the card title they would get on approval.
            */
            const derivedLabel = fusionCore.deriveTaskLabelFromDescription(params.description, 80);
            const title = params.title?.trim()
              || (derivedLabel === fusionCore.FALLBACK_TASK_TITLE ? "Follow-up task" : derivedLabel);
            await options.messageStore.sendMessage({
              fromId: options.sourceAgentId ?? provenance?.sourceAgentId ?? "ephemeral-worker", fromType: "agent", toId: DASHBOARD_USER_ID, toType: "user", type: "agent-to-user",
              content: `Task proposal awaiting validation: ${title}`,
              metadata: { kind: "task-proposal", proposalStatus: "pending", proposalIdempotencyKey: randomUUID(), taskId: options.sourceTaskId, proposedTask: { title, description: params.description, workflowId: params.workflow_id, dependencies: params.dependencies } },
            });
            return { content: [{ type: "text" as const, text: "Task proposal submitted to the operator for validation; no task was created." }], details: { proposed: true } };
          }
        }
        const workflowId = params.workflow_id?.trim() || undefined;
        /*
        FNXC:MissionAdmission 2026-09-20-05:15:
        Every create surface accepts lineage-free ordinary intake. Supplied or inherited lineage remains validation-gated so invalid mission references never persist.
        */
        const lineage = await resolveApprovedMissionLineage(
          store,
          params.mission_lineage,
          options?.sourceTaskId ?? provenance?.sourceParentTaskId,
        );
        if (lineage && "error" in lineage) {
          return { content: [{ type: "text" as const, text: `ERROR: ${lineage.error}` }], details: { rule: "mission-lineage-required" }, isError: true };
        }
        /*
        FNXC:Workflows 2026-07-05-00:00:
        fn_task_create must NOT hardcode column:"triage" here. TaskStore.createTask already
        resolves the landing column from the selected-or-default workflow's intake-trait
        column (input.column || resolvedEntryColumn || "triage" in _createTaskInternal); a
        hardcoded override here defeated that resolution and made a non-triage intake column
        (e.g. a custom workflow's "Inbox" hold column) dead configuration, since the card
        always jumped straight into triage and started the Planner seam immediately.
        Omitting `column` lets a custom workflow's Inbox-style intake column capture new
        cards inert (no bootstrap spec generation) while the default builtin:coding workflow
        still resolves to "triage" (byte-identical prior behavior).
        */
        const { task, wasDuplicate } = await createAgentTask(store, {
          // FNXC:TaskTitleHygiene 2026-09-26-02:28 (RUFU-295): an explicit title is the caller's own words.
          // FNXC:TaskTitleCreationFloor 2026-11-25-16:35 (RUFU-864): a string title is forwarded verbatim, blank
          // included - `createAgentTask` refuses it. Dropping it here was the silent-accept path.
          ...(typeof params.title === "string" ? { title: params.title } : {}),
          description: params.description,
          dependencies: params.dependencies,
          ...(workflowId ? { workflowId } : {}),
          ...(lineage ? { missionId: lineage.missionId, sliceId: lineage.sliceId } : {}),
          ...(await definedFeatureBootstrapInput(store, lineage, workflowId)),
          source: {
            sourceType: provenance?.sourceType ?? "api",
            sourceAgentId: provenance?.sourceAgentId,
            sourceRunId: provenance?.sourceRunId,
            sourceParentTaskId: provenance?.sourceParentTaskId ?? options?.sourceTaskId,
            // Decision A: lineage metadata is deliberately distinct from feature.taskId.
            ...(lineage ? { sourceMetadata: { missionLineage: lineage } } : {}),
          },
        }, options);
        /*
        FNXC:PlatformHandoff 2026-12-10-16:51 (RUFU-227):
        The platform-defect branch. The local card already exists (createAgentTask above), so a
        refused handoff is reported HONESTLY: the card is in this project only, with the named
        refusal code — never a silent local-only success and never a fabricated cross-project
        result. On success the details keep `taskId` so the heartbeat tracking wrapper's
        `resultJson.tasksCreated` accounting stays correct, and the returned text names the
        target card and the park state (a park failure after a successful copy is reported as
        copy-succeeded-plus-named-failure, never plain success).
        */
        if (params.platformDefect === true) {
          const auditAgentId = provenance?.sourceAgentId ?? options?.sourceAgentId ?? fusionCore.DEFAULT_HANDOFF_AUDIT_AGENT_ID;
          const outcome = await runPlatformDefectHandoff({
            sourceStore: store,
            sourceTask: task,
            auditAgentId,
          });
          if (outcome.status === "completed") {
            const parkNote = outcome.sourceParked
              ? "The local card is parked with reason platform-handoff and tracks the twin's live status."
              : `WARNING: the copy succeeded but parking the local card failed (${outcome.parkError ?? "unknown"}).`;
            return {
              content: [{
                type: "text" as const,
                text: outcome.response.deduped
                  ? `Platform handoff replayed: ${task.id} is already filed in platform project ${outcome.response.targetProjectName} as ${outcome.response.targetTaskId}. ${parkNote}`
                  : `Created ${task.id} and filed it to platform project ${outcome.response.targetProjectName} as ${outcome.response.targetTaskId}. ${parkNote}`,
              }],
              details: {
                taskId: task.id,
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
              text: `ERROR: Created ${task.id}, but the platform handoff was refused (${outcome.refusalCode})${detail}. The card exists in this project only; no cross-project copy was made.`,
            }],
            details: {
              taskId: task.id,
              wasDuplicate,
              platformHandoff: { status: "refused", refusalCode: outcome.refusalCode },
            },
            isError: true,
          };
        }
        const deps = task.dependencies.length ? ` (depends on: ${task.dependencies.join(", ")})` : "";
        const workflow = workflowId ? ` (workflow: ${workflowId})` : "";
        /*
        FNXC:TaskTitleHygiene 2026-09-26-02:28 (RUFU-295): the create confirmation echoes the card's LABEL,
        not the raw description. Echoing the whole description meant an agent that passed `title` never saw
        its own title land (so it could not tell a stored title from a derived one), and a caller that
        passed no title saw a wall of prose where the board shows one line.
        */
        const echoedLabel = task.title?.trim()
          || fusionCore.deriveTaskLabelFromDescription(task.description, 80);
        return {
          content: [{
            type: "text" as const,
            text: `${wasDuplicate ? "Linked existing" : "Created"} ${task.id}: ${echoedLabel}${deps}${workflow}`,
          }],
          details: { taskId: task.id, wasDuplicate },
        };
      } catch (err) {
        /*
        FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): the chokepoint's typed refusal becomes this lane's
        established `ERROR:` tool text. Session-safe by construction: the agent hears which code points to
        rewrite and the run continues, instead of an exception escaping execute and failing the card.
        */
        if (err instanceof AgentTextCharsetError) {
          return {
            content: [{ type: "text" as const, text: `ERROR: ${err.rejection}` }],
            details: { field: err.field, code: "AGENT_TEXT_CHARSET" },
            isError: true,
          };
        }
        if (err instanceof Error && err.message.startsWith("Task ID already exists:")) {
          return {
            content: [{ type: "text" as const, text: `ERROR: ${err.message}` }],
            details: {},
            isError: true,
          };
        }
        if (err instanceof Error && (err as { code?: string }).code === "SELF_DEFEATING_DEPENDENCY") {
          return {
            content: [{ type: "text" as const, text: `ERROR: ${err.message}` }],
            details: {},
            isError: true,
          };
        }
        /*
        FNXC:TaskTitleCreationFloor 2026-11-25-16:35 (RUFU-864):
        The chokepoint's blank-title refusal becomes this lane's `ERROR:` tool text, session-safe like the
        charset branch above: the agent hears that the card would have had no name and can re-issue the
        call with one, rather than the exception escaping `execute` and failing the card.
        */
        if (err instanceof Error && (err as { code?: string }).code === TASK_TITLE_BLANK_CODE) {
          return {
            content: [{ type: "text" as const, text: `ERROR: ${err.message}` }],
            details: { code: TASK_TITLE_BLANK_CODE },
            isError: true,
          };
        }
        throw err;
      }
    },
  };
}

type TaskListClamp = (lines: string[], opts?: { maxChars?: number; hint?: string }) => string;
type TaskListFormatter = (
  lines: string[],
  opts?: { maxChars?: number; clamp?: TaskListClamp; hint?: string },
) => string;

function inlineTaskReadListFallback(
  lines: string[],
  opts: { maxChars?: number } = {},
): string {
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

function resolveTaskReadListFormatter(core: { formatTaskListText?: unknown }): TaskListFormatter {
  return typeof core.formatTaskListText === "function"
    ? (core.formatTaskListText as TaskListFormatter)
    : inlineTaskReadListFallback;
}

function formatTaskReadLines(lines: string[], emptyStateText: string, hint?: string): string {
  if (lines.length === 0) {
    return emptyStateText;
  }
  const formatter = resolveTaskReadListFormatter(fusionCore);
  /*
  FNXC:TaskListNarrowingHonesty 2026-12-15-01:20 (RUFU-1338): the search surfaces pass their own hint
  (`query`/`limit`, the parameters they actually accept) so an oversized search output never points at
  `column`. The list surfaces pass none and keep the default literal byte-for-byte.
  */
  const text = formatter(lines, {
    clamp: fusionCore.clampTaskListText,
    ...(hint ? { hint } : {}),
  });
  return text.trim().length > 0 ? text : emptyStateText;
}

/*
FNXC:TaskListNarrowingHonesty 2026-12-15-01:10 (RUFU-1338):
One render for every narrowed fn_task_list surface (heartbeat factory and the triage copy), so the header
wording, the "N of M" totals, and the non-empty named empty state cannot drift between copies:
- neither parameter passed: output is byte-identical to the un-narrowed listing, empty state included;
- narrowing requested with matches: one header states the measured totals, e.g. `Active tasks in
  in-review (3 of 454):`;
- a filter that matched nothing: explicit non-empty text naming the column and how many active cards
  exist elsewhere. An agent tool never returns empty or whitespace-only text (FN-6630: hosts imageify
  empty blocks), which is why the un-narrowed empty state stays "No active tasks." and every narrowed
  miss names its own column instead.
*/
export function renderNarrowedTaskListText(
  narrowed: TaskListNarrowingResult<Task>,
  lines: string[],
): string {
  const emptyStateText = "No active tasks.";
  if (narrowed.appliedColumn === undefined && narrowed.appliedLimit === undefined) {
    return formatTaskReadLines(lines, emptyStateText);
  }
  if (narrowed.matchedTotal === 0) {
    return narrowed.appliedColumn !== undefined
      ? `No active tasks in ${narrowed.appliedColumn}. ${narrowed.totalActive} active task(s) exist in other columns.`
      : emptyStateText;
  }
  const header = narrowed.appliedColumn !== undefined
    ? `Active tasks in ${narrowed.appliedColumn} (${narrowed.matchedTotal} of ${narrowed.totalActive}):`
    : `Active tasks (${narrowed.matchedTotal} of ${narrowed.totalActive}):`;
  return formatTaskReadLines([header, ...lines], emptyStateText);
}

/** Whether a narrowing parameter was requested, so `details` gains its totals only then. */
export function taskListNarrowingRequested(params: { column?: string; limit?: number }): boolean {
  return params.column !== undefined || params.limit !== undefined;
}

/*
FNXC:ToolOutputBudget 2026-08-03-06:41:
FN-8614 requires high-volume read tools to preserve their identifying headers while
providing a useful source-level stop before the universal per-result wrapper runs.
The hint names the narrowing surface instead of silently tail-cutting an agent's context.
*/
const SEMANTIC_TOOL_READ_MAX_CHARS = 12_000;
/** Reserved room for the row-withholding notice so the assembled full-detail response still fits its budget. */
const FULL_DETAIL_WITHHOLD_NOTICE_MIN_ROOM = 220;
/** Maximum persisted tool-detail characters shown per row in normal agent log reads. */
export const AGENT_LOG_READ_DETAIL_PREVIEW_MAX = 600;

function trimSemanticToolRead(text: string, hint: string): string {
  if (text.length <= SEMANTIC_TOOL_READ_MAX_CHARS) return text;
  const marker = `\n\n[Output truncated; ${hint}]`;
  return text.slice(0, Math.max(0, SEMANTIC_TOOL_READ_MAX_CHARS - marker.length)) + marker;
}

/*
FNXC:TaskTitleDerivation 2026-09-26-02:43:
RUFU-295: the one label projection for agent-facing task lines. A titleless card used to be shown as
the raw first 80 characters of its description, so a spec-shaped card read to the agent as
`## Pôvodný popis\n\n- bullet`. It now gets the same markdown-aware first sentence the board renders,
so an agent reasons about the same label a human reads. A genuinely blank description keeps its
explicit `(no description)` sentinel rather than the generic untitled label.
*/
/*
FNXC:TaskOwnershipRead 2026-12-18-20:03 (RUFU-1096):
Every agent-facing row and show renders the SAME derived ownership answer through the two `@fusion/core`
formatters (`deriveTaskOwnership` + `formatTaskOwnershipToken` / `formatTaskOwnershipLine`), so no surface can
state ownership differently. The row-shape helpers below extract the ownership sources from a task row and
apply the guards the FN-6573 pattern established: a stale `@fusion/core` dist without the new symbols must
degrade to the previous line shape, never crash a board read (`(0, _core.deriveTaskOwnership) is not a
function` is the recorded failure class). `branch` and `worktree` are deliberately NOT in the source row:
they are planner scratch, never holder evidence (see the derivation's own header).
*/
export interface TaskOwnershipSourceRow {
  id: string;
  column: string;
  assignedAgentId?: string;
  checkedOutBy?: string;
  status?: string;
  firstExecutionAt?: string;
  executionStartedAt?: string;
}

/** Extract the derivation input from a task row. Every source key is always present, so a fully-read row never hits the partial-projection rung. */
export function taskOwnershipInputForTask(task: TaskOwnershipSourceRow): fusionCore.TaskOwnershipInput {
  return {
    assignedAgentId: task.assignedAgentId,
    checkedOutBy: task.checkedOutBy,
    column: task.column,
    status: task.status,
    firstExecutionAt: task.firstExecutionAt,
    executionStartedAt: task.executionStartedAt,
  };
}

/** Whether the runtime `@fusion/core` exposes the ownership derivation (the FN-6573 stale-dist guard). */
function hasTaskOwnershipFormatter(): boolean {
  return typeof fusionCore.deriveTaskOwnership === "function"
    && typeof fusionCore.formatTaskOwnershipToken === "function"
    && typeof fusionCore.formatTaskOwnershipLine === "function";
}

/** The compact owner suffix for a list/search row: ` owner:...`, or `""` on a stale core dist. */
export function taskOwnershipCompactSuffix(task: TaskOwnershipSourceRow): string {
  try {
    if (!hasTaskOwnershipFormatter()) return "";
    return ` ${fusionCore.formatTaskOwnershipToken(fusionCore.deriveTaskOwnership(taskOwnershipInputForTask(task)))}`;
  } catch {
    return "";
  }
}

/** The human-readable Owner line for a show rendering, given optional single-card enrichment. */
export function taskOwnershipShowLine(
  task: TaskOwnershipSourceRow,
  enrichment?: fusionCore.TaskOwnershipEnrichment,
): string {
  try {
    if (!hasTaskOwnershipFormatter()) return "";
    const input = taskOwnershipInputForTask(task);
    return fusionCore.formatTaskOwnershipLine(
      fusionCore.deriveTaskOwnership(input, enrichment ? { enrichment } : {}),
      input,
    );
  } catch {
    return "";
  }
}

/**
 * The store-aware single-card enrichment read for `fn_task_show` and the re-bind guard: ONE indexed work-item
 * read for ONE card. A throw or a missing method is `{ unavailable: true }` — never `unassigned`, because a read
 * that could not answer must not read as an invitation to re-bind live work.
 */
export async function readTaskOwnershipEnrichment(
  store: Partial<Pick<TaskStore, "listWorkflowWorkItemsForTask">>,
  taskId: string,
): Promise<fusionCore.TaskOwnershipEnrichment> {
  try {
    if (typeof store.listWorkflowWorkItemsForTask !== "function") {
      return { unavailable: true };
    }
    const items = await store.listWorkflowWorkItemsForTask(taskId);
    return { workItems: items };
  } catch {
    return { unavailable: true };
  }
}

function formatTaskSummaryLine(task: { id: string; column: string; title?: string | null; description: string; dependencies: string[]; assignedAgentId?: string; checkedOutBy?: string; status?: string; firstExecutionAt?: string; executionStartedAt?: string }): string {
  const desc = task.title?.trim()
    || (task.description.trim() ? fusionCore.deriveTaskLabelFromDescription(task.description, 80) : "(no description)");
  const deps = task.dependencies.length ? ` [deps: ${task.dependencies.join(", ")}]` : "";
  /* FNXC:TaskOwnershipRead 2026-12-18-20:03 (RUFU-1096): the compact owner token rides on every list/search row. */
  return `${task.id} (${task.column}): ${desc}${deps}${taskOwnershipCompactSuffix(task)}`;
}

/**
 * FNXC:AgentTooling 2026-06-27-14:05:
 * Shared read-only task discovery factories must return host-safe text and be reusable by triage, chat/planning, and heartbeat surfaces. Heartbeat agents now receive task read tools through this single store-backed implementation instead of bespoke copies.
 *
 * FNXC:AgentTooling 2026-06-27-00:00:
 * Triage and planning-board surfaces now use canonical `fn_task_show`; deprecated `fn_task_get` survives only as a recognition alias in action-gate and analytics compatibility paths, not as a model-visible registered tool.
 *
 * FNXC:BoardReadToolDescriptions 2026-10-15-00:01:
 * RUFU-378: the row-shape sentence no longer claims it "Returns ID, description, column". Each row is
 * `ID (column): label [deps: …]` where label is `task.title` or a description clamped to 80 characters,
 * so naming the field "description" told duplicate-checking agents their truncated intake stub was the
 * card's text. It says "label" now and appends the shared `TASK_BOARD_READ_CAVEAT`, which sends the
 * caller to `fn_task_show` for the full description and PROMPT.md before any duplicate, status, or scope
 * judgement. `packages/engine/src/__tests__/board-read-tool-descriptions.test.ts` owns that contract.
 */
/*
FNXC:BoardReadPerCardCost 2026-12-05-14:49 (RUFU-803 — one board reader, and it names its own cost):
There were TWO board readers, not one: `createTaskListTool` and triage's registered `fn_task_list`, each
with its own `listTasks` option bag, its own terminal resolution, and its own drifted idea of what to ask
for. Every future fix had to be made twice, and the FNXC notes at both sites say exactly that. This is the
single owner of the READ; each surface keeps its own clamp and formatter, so the two printed boards can
still differ where they deliberately do.

It also STATES its read shape. Before this, "the board read is slow" was not separable into "N selection
SELECTs" and "N PROMPT.md reads" even from a 20-minute log, because neither number existed anywhere. The
tallies are counted at the store seam by `prefetchWorkflowSelections` and the IR resolver — never inferred
from cache size, per the rule `packages/engine/src/execution/hold-release.ts` states: cache-size growth is
not evidence.

`includeDone: false` is what both board surfaces use: skipping terminal resolution entirely is why an
opt-in done listing costs zero selection reads. The tallies are returned live and snapshotted by each
caller on the way out, so no surface hands a caller a mutable accumulator.
*/
export interface AgentBoardReadOptions {
  /** Resolve the Complete lanes at all. `false` filters terminal cards; `true` skips the resolution. */
  includeDone: boolean;
}

export interface AgentBoardRead {
  rows: Task[];
  selectionReads: WorkflowSelectionReadTally;
  definitionReads: WorkflowDefinitionReadTally;
}

export async function readBoardTaskRowsForAgent(
  store: TaskStore,
  options: AgentBoardReadOptions,
): Promise<AgentBoardRead> {
  /*
  Pass-scoped, never module-scope: a selection cache or IR map that outlived the call would serve the next
  board read rows the board no longer has. Selections invalidate lane state, so the next pass must observe
  them (see the note on `resolveWorkflowIrForTaskWithProvenance`).
  */
  const selectionCache: WorkflowSelectionCache = new Map();
  const irCache = new Map<string, WorkflowIr>();
  const selectionReads: WorkflowSelectionReadTally = { batched: 0, singles: 0 };
  const definitionReads: WorkflowDefinitionReadTally = { definitions: 0 };
  /*
  FNXC:BoardReadFieldDeclaration 2026-12-05-14:49 (RUFU-803): `description` is the only wide field either
  board surface prints — `id`, `column`, `title` and `dependencies` are always-selected columns. Declaring
  it is what makes `stepsDeclared` false and the per-card `PROMPT.md` sync zero.
  FNXC:BoardReadPerCardCost 2026-12-05-14:49: `slim` already implies `excludeLog`
  (`effectiveExcludeLog = options?.excludeLog === true || slim`), so naming it here is not a divergence
  from the copy that omitted it; the two reads were always the same column set.
  */
  const tasks = await store.listTasks({
    slim: true,
    includeArchived: false,
    excludeLog: true,
    fields: ["description"],
    selectionCache,
    irCache,
    selectionReadTally: selectionReads,
    definitionReadTally: definitionReads,
  });
  if (options.includeDone) {
    return { rows: tasks, selectionReads, definitionReads };
  }
  const isTerminal = await resolveTerminalColumnsForTasks(store, tasks, {
    selectionCache,
    selectionReadTally: selectionReads,
    definitionReadTally: definitionReads,
  });
  return { rows: tasks.filter((task) => !isTerminal(task)), selectionReads, definitionReads };
}

export function createTaskListTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_task_list",
    label: "List Tasks",
    description:
      "List active tasks that have not reached their workflow's Complete column. Returns ID, label, column, " +
      "owner (the derived ownership answer: agent, lease, lane, none, or unknown), " +
      "and dependencies for each. Use to discover work and check for duplicates. " +
      TASK_BOARD_READ_CAVEAT,
    parameters: taskListParams,
    execute: async (_callId: string, params: Static<typeof taskListParams>) => {
      const { rows, selectionReads, definitionReads } = await readBoardTaskRowsForAgent(store, { includeDone: false });
      /*
      FNXC:TaskListNarrowingHonesty 2026-12-15-01:10 (RUFU-1338): the filter this surface advertises, executed
      through the one pure core helper AFTER the terminal-column filter, so `column` narrows live cards only
      and `limit` caps rows after the match. With no parameters the render stays byte-identical to before.
      */
      const narrowed = applyTaskListNarrowing(rows, { column: params.column, limit: params.limit });
      const lines = narrowed.rows.map(formatTaskSummaryLine);
      const narrowingRequested = taskListNarrowingRequested(params);
      return {
        content: [{ type: "text" as const, text: renderNarrowedTaskListText(narrowed, lines) }],
        /*
        FNXC:BoardReadPerCardCost 2026-12-05-14:49 (RUFU-803): the read shape travels with the result, so a
        slow board read is diagnosable from the tool record alone — `singles` growing with the card count is
        stage 1 coming back, a nonzero parse count would be stage 2. Snapshotted, not the live tally.
        */
        details: {
          count: narrowed.rows.length,
          ...(narrowingRequested
            ? {
              totalActive: narrowed.totalActive,
              column: narrowed.appliedColumn ?? null,
              limit: narrowed.appliedLimit ?? null,
            }
            : {}),
          selectionReads: { ...selectionReads },
          definitionReads: { ...definitionReads },
        },
      };
    },
  };
}

export function createTaskSearchTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_task_search",
    label: "Search Tasks",
    description:
      "Keyword search across active tasks by default. " +
      "Done history is opt-in and must not be used for duplicate detection. " +
      TASK_BOARD_READ_CAVEAT,
    parameters: taskSearchParams,
    execute: async (_id: string, params: Static<typeof taskSearchParams>) => {
      const query = params.query.trim();
      if (query.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No tasks matched." }],
          details: { count: 0 },
        };
      }
      const limit = Math.min(50, Math.max(1, Math.floor(params.limit ?? 20)));
      /*
      FNXC:BoardReadFieldDeclaration 2026-12-05-14:49 (RUFU-803): the searched row prints the same fields the
      listed row prints, so it declares the same one wide field. Without the declaration every hit's
      `PROMPT.md` was read and parsed inside `searchTasksImpl`'s hydrator — the same per-card file cost the
      list read had, bounded only by this tool's `limit <= 50` clamp.
      */
      const results = await store.searchTasks(query, {
        slim: true,
        includeArchived: false,
        limit,
        fields: ["description"],
      });
      const includeDone = params.includeDone ?? false;
      /*
      FNXC:BoardReadPerCardCost 2026-12-05-14:49 (RUFU-803): the search surface reports the same read shape
      as the list surface. Its `limit <= 50` clamp is what made it the discriminator for this defect
      (20 371-60 663 ms at 50 rows = 0.4-1.2 s per card, RUFU-801), so the number that proved the diagnosis
      is now the number the tool publishes. `includeDone: true` skips terminal resolution and reads nothing.
      */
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
      const filtered = includeDone ? results : results.filter((task) => !isTerminalResult!(task));
      const lines = filtered.map(formatTaskSummaryLine);
      const text = formatTaskReadLines(
        lines.length > 0 ? [`Search results for "${query}" (${filtered.length}):`, ...lines] : [],
        "No tasks matched.",
        /* FNXC:TaskListNarrowingHonesty 2026-12-15-01:20 (RUFU-1338): search narrows by query/limit, never column. */
        fusionCore.TASK_SEARCH_TRUNCATION_HINT,
      );
      return {
        content: [{ type: "text" as const, text }],
        details: {
          count: filtered.length,
          selectionReads: { ...selectionReads },
          definitionReads: { ...definitionReads },
        },
      };
    },
  };
}

/*
FNXC:PatchnodeChat 2026-08-28-12:16:
Chat reads the same permanent, per-delivery ledger as the dashboard and never looks task rows up, so later-deleted deliveries remain answerable.

FNXC:HistoryChat 2026-09-04-09:35:
FN-293 completes the agent-facing rename by exposing only `fn_history_read`, without a compatibility alias.
The HTTP route, PostgreSQL table, view id, i18n keys, and `@fusion/core` types and methods intentionally retain their stable `patchnode` identifiers.
*/
/*
FNXC:CrossCardWriteAuth 2026-09-24-00:45:
RUFU-281 carve-out: `fn_history_read` is TARGETLESS BY DESIGN and stays outside the write-target seam. It is
a read over the permanent daily delivery ledger (`store.listPatchnodeEntries`) filtered by query/date/limit —
it resolves no card at all, so there is no default-vs-named-target ambiguity to guard and nothing to misfile.
A per-card target would be a new filter feature, not a write-authorization fix.
*/
export function createHistoryReadTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_history_read",
    label: "Read History",
    description: "Read the permanent daily history of completed and reverted task deliveries.",
    parameters: historyReadParams,
    execute: async (_id: string, params: Static<typeof historyReadParams>) => {
      const limit = Math.min(50, Math.max(1, Math.floor(params.limit ?? 20)));
      const result = await store.listPatchnodeEntries({
        ...(params.query?.trim() ? { query: params.query.trim() } : {}),
        ...(params.from ? { from: params.from } : {}),
        ...(params.to ? { to: params.to } : {}),
        limit,
      });
      const days = fusionCore.groupPatchnodeEntriesByDay(result.entries);
      if (days.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No History entries matched." }],
          details: { dayCount: 0, entryCount: 0 },
        };
      }
      const lines = days.flatMap((day) => [
        `## ${day.day}`,
        ...day.entries.map((entry) => {
          const cancelled = entry.kind === "reverted" ? "CANCELLED — " : "";
          const reverted = entry.kind === "completed" && entry.revertedAt
            ? ` (reverted ${entry.revertedAt.slice(0, 10)})`
            : "";
          /*
          FNXC:HistoryChat 2026-09-15-23:26:
          FN-444: chat reads the same durable ledger as the History window, so it inherits the same
          degenerate rows — an entry captured before the ledger learned the canonical task label, or one
          whose task has since been deleted, stores its own task id as label and body. Each segment is
          therefore emitted only when it adds information, so the identifier is never repeated on a line.
          The `CANCELLED — ` and ` (reverted YYYY-MM-DD)` markers are unchanged.
          */
          const label = entry.title.trim() && entry.title.trim() !== entry.taskId ? entry.title : "";
          const body = entry.body.trim() && entry.body.trim() !== entry.taskId && entry.body !== label ? entry.body : "";
          return `${cancelled}${entry.taskId}${label ? ` — ${label}` : ""}${body ? `: ${body}` : ""}${reverted}`;
        }),
      ]);
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: { dayCount: days.length, entryCount: result.entries.length },
      };
    },
  };
}

export function createTaskShowTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_task_show",
    label: "Show Task",
    /*
    FNXC:GateEvidenceRead 2026-12-01-19:40 (RUFU-606):
    The description names the gate/merge evidence block because a lane that does not know the block exists
    asks another agent for gate state and writes the answer onto the card as fact (measured twice on the
    RUFU-326 lane). It deliberately does not spell the bypass audit tokens: the block emits those only on a
    gate row that was actually bypassed, and a description that contains them would make a naive text
    search of this tool's own output report a waiver that does not exist.
    */
    description:
      "Show full details for a task including its PROMPT.md content, plus a canonical bounded block of gate and merge evidence (each enabled gate's status, verdict and completion time, an operator waiver, an automatic remediation archive, a retired planning episode marked as not current evidence, an enabled gate with zero result rows, and mergedAt/mergeConfirmed/commitSha). " +
      "Read that block instead of asking another agent what a gate said.",
    parameters: taskShowParams,
    execute: async (_id: string, params: Static<typeof taskShowParams>) => {
      /*
      FNXC:StoreErrorShape 2026-09-23-06:00:
      STAS-251. The lookup used to share one catch with the whole render block, so during the
      2026-09-23 boot stall a slow pool answered as `Task STAS-250 not found.` — and the agent
      rebuilt a card that was alive the whole time. Only the store's typed not-found may name a
      missing card; anything else the board could not answer is reported as the board being
      unavailable, because "absent" and "unreachable" send an agent in opposite directions.
      */
      let task: Task;
      try {
        task = await store.getTask(params.id);
      } catch (error) {
        if (!isTaskNotFoundError(error)) {
          return storeErrorResult(`Task ${params.id} could not be read`, error);
        }
        return {
          content: [{ type: "text" as const, text: `Task ${params.id} not found.` }],
          details: {},
        };
      }
      /*
      FNXC:CommentDelivery 2026-09-27-16:45 (RUFU-259):
      The comment section is appended AFTER PROMPT.md so the trim budget still favours the card's own
      spec over comment traffic, and an unmatched id is rendered as an explicit miss rather than
      dropped — the silent drop is what let a wake advertise a body nobody could fetch.
      */
      const commentSection = renderTaskCommentSection(task, params.commentIds);
      /*
      FNXC:TaskOwnershipRead 2026-12-18-20:03 (RUFU-1096):
      Single-card enrichment: one indexed work-item read for one card, so a card an execution lane holds
      (assignment cleared by the handoff, no checkout lease) answers `lane-held` here and never reads as
      unclaimed. A throw or a missing method is `{ unavailable: true }`, never `unassigned`.
      */
      const ownershipEnrichment = await readTaskOwnershipEnrichment(store, task.id);
      const ownershipLine = taskOwnershipShowLine(task, ownershipEnrichment);
      /*
      FNXC:GateEvidenceRead 2026-12-01-19:40 (RUFU-606):
      The evidence block is placed BEFORE the PROMPT.md body on purpose. `trimSemanticToolRead` tail-cuts at
      SEMANTIC_TOOL_READ_MAX_CHARS, so on a card whose spec alone exceeds that budget a block rendered after
      the prompt would be cut off — reproducing the exact defect this card reports (a 105 KiB card whose
      gate rows no available read could reach). The card's own spec keeps its priority; the block is small
      and hard-capped, so it costs the prompt almost nothing.
      */
      const parts = [
        `ID: ${task.id}`,
        task.title ? `Title: ${task.title}` : null,
        `Column: ${task.column}`,
        `Status: ${task.status ?? task.column}`,
        ownershipLine || null,
        task.dependencies.length ? `Dependencies: ${task.dependencies.join(", ")}` : null,
        renderTaskGateEvidenceSection(task),
        `Description: ${task.description || "(no description)"}`,
        Array.isArray(task.steps) && task.steps.length
          ? `Steps:\n${task.steps.map((step, index) => `  ${index}. ${step.name} — ${step.status}`).join("\n")}`
          : null,
        "",
        "PROMPT.md:",
        task.prompt || "(not yet specified)",
        commentSection || null,
      ].filter((part): part is string => typeof part === "string");
      return {
        content: [{
          type: "text" as const,
          text: trimSemanticToolRead(
            parts.join("\n") || `Task ${params.id} has no details.`,
            "use fn_task_document_read or a focused task query for more",
          ),
        }],
        details: { taskId: task.id },
      };
    },
  };
}

/*
FNXC:StallFactsToolRead 2026-12-18-09:25 (RUFU-1205):
`fn_task_stall_facts` is a PROJECTION-ONLY read: every field it prints has an owner that computes it
(the episode readers, `liveWithheldAdmissionEpisode`, `resolvePreMergeGateForTask`,
`getTaskMergeBlocker`, `safeComputeDeferralCapacityGateFacts`, the lane-leg and delivery classifiers),
and it moves, reserves, releases, and re-derives nothing. RUFU-393 and RUFU-807 make the observer the
writer precisely so a badge cannot outlive its cause; a read-time reconstruction of "how long has this
been stuck" would be a second authority competing with the episode's own stamps, so the elapsed claims
here come from the episodes' own `firstAt` through the exported age helpers, never from `updatedAt` or
from an inference at read time (RUFU-350).

Absence is never collapsed (RUFU-372's honest-absence rule, the lane-legs invariant): `no-episode`,
`not consulted`, `unknown`, `not recorded`, and proven negatives are distinct answers, and a capacity
question nobody asked answers `not consulted`, never `0 of 0`. A `null` unprobed delivery count is
never rendered as `0`, because no squash-landed branch can fall to zero by ancestry distance (RUFU-1170).

Cost: the default sections (`admission`, `gates`) cost one card read plus the gate-resolution store
reads and no git and no pool read; `capacity` samples exactly one pool through the bounded safe wrapper
(the call-site ratchet forbids the raw compute); `delivery` runs bounded git probes and only when a
project root is available. Board scope costs exactly one board read (the same `fn_task_list` read),
zero git spawns, zero pool reads, and is capped at STALL_FACTS_BOARD_ROW_CAP rows.
*/

/** Board-scoped candidate cap: a bounded holder/row list, per the intake's cost bound. */
const STALL_FACTS_BOARD_ROW_CAP = 50;
/** Wall-clock backstop for the whole call. A tool that cannot answer says `unavailable`, never empty. */
const STALL_FACTS_WALL_CLOCK_MS = 20_000;

export const taskStallFactsParams = Type.Object({
  id: Type.Optional(Type.String({
    description: "Task ID (e.g. FN-001) for the single-card projection. Resolved through the same store read fn_task_show uses.",
  })),
  board: Type.Optional(Type.Boolean({
    description: "Project the board-scoped summary instead of one card: one board read, held candidates only, capped at 50 rows. Costs no git, pool, or lease reads.",
  })),
  sections: Type.Optional(Type.Array(Type.Union([
    Type.Literal("admission"),
    Type.Literal("gates"),
    Type.Literal("capacity"),
    Type.Literal("delivery"),
  ]), {
    description: "Sections to render. Default admission+gates. capacity samples one pool (bounded); delivery runs git probes and needs a project root.",
  })),
});

export interface TaskStallFactsToolOptions {
  /** The project root for the git-backed delivery section. Lanes without one get `not consulted`. */
  rootDir?: string;
}

function normalizeStallFactsSections(sections: readonly string[] | undefined): Array<"admission" | "gates" | "capacity" | "delivery"> {
  const known = new Set(["admission", "gates", "capacity", "delivery"]);
  const requested = (sections ?? ["admission", "gates"]).filter((section): section is "admission" | "gates" | "capacity" | "delivery" => known.has(section));
  return requested.length > 0 ? requested : ["admission", "gates"];
}

/*
FNXC:StallFactsToolRead 2026-12-20-21:08 (RUFU-1511):
Advisory A3 from the RUFU-1205 review: the held filter counted `typeof row.overlapBlockedBy === "string"`
while the per-row signal renderer requires a truthy overlap (`typeof ... === "string" && row.overlapBlockedBy`),
so a row whose only signal was the empty string was counted "held" while rendering zero signals. The filter
and the renderer consume the same field semantics and must agree exactly: a row counted held always renders
at least one signal, and a row rendering zero signals is never counted held. For string values both admit
precisely the non-empty strings.
*/
/** Whether a board row carries a held signal worth naming in the board summary. Field reads only. */
function hasStallFactsBoardSignal(row: Task): boolean {
  return row.stallReason !== undefined
    || readWipAdmissionStallEpisode(row.sourceMetadata) !== undefined
    || row.paused === true
    || row.userPaused === true
    || row.status === "blocked"
    || row.status === "failed"
    || (typeof row.overlapBlockedBy === "string" && row.overlapBlockedBy !== "");
}

/*
FNXC:StallFactsToolRead 2026-12-20-21:08 (RUFU-1511):
The RUFU-1205 intake enumerates live-session ownership under Card disposition, but the projection did not
render that fact or a named absence for it. The owning authority is the engine-executor liveness triple
(activeSessionRegistry / executingTaskLock / isTaskActive) in packages/engine/src/executor/task-liveness.ts,
which is engine runtime state outside this store-only read's dependency set (resolution 1 of the RUFU-1205
review: render the named absence, do not wire the liveness authority into this factory). The constant
`not consulted` line keeps the honest-absence contract (RUFU-372): a reader can distinguish "this read did
not consult the registry" from "nobody owns the card", which a silent omission cannot.
*/
/** The identity + disposition half of a single-card answer, so one answer is actionable alone. */
function renderStallFactsDisposition(task: Task): string[] {
  const lines = [
    `${task.id} (${task.column}): ${task.title?.trim() || (task.description.trim() ? fusionCore.deriveTaskLabelFromDescription(task.description, 80) : "(no description)")}`,
    `Disposition: status=${task.status ?? "none"} paused=${task.paused === true} pausedReason=${task.pausedReason?.trim() || "none"} userPaused=${task.userPaused === true ? true : false}`,
    `error: ${task.error?.trim() ? task.error.trim() : "none"}`,
    `overlapBlockedBy: ${task.overlapBlockedBy?.trim() || "none"}`,
    `dependencies: ${task.dependencies.length ? task.dependencies.join(", ") : "none"}`,
    "live-session ownership: not consulted (engine liveness registry is outside this read's dependency set)",
  ];
  return lines;
}

/** Elapsed rendering shared by the episode lines: `formatWipAdmissionStallWait` owns the compact shape. */
function formatStallFactsWait(ms: number): string {
  return formatWipAdmissionStallWait(Math.max(0, ms));
}

function renderStallFactsAdmission(task: Task, nowMs: number): string[] {
  const lines: string[] = [];
  /*
  The liveness verdict and the elapsed claim of the longest live wait come from the ONE exported liveness
  decider (RUFU-1203), never from a re-run of the floor arithmetic here.
  */
  const live = liveWithheldAdmissionEpisode(task.sourceMetadata, nowMs);
  lines.push(
    live
      ? `Live withheld admission: kind=${live.kind} code=${live.code} waited=${formatStallFactsWait(live.waitedMs)} stallCount=${live.stallCount}`
      : "Live withheld admission: none (no episode answers the liveness authority)",
  );
  lines.push(`Stall code: ${task.stallReason ? `${task.stallReason.code} (observed ${task.stallReason.observedAt})` : "none"}`);

  const wip = readWipAdmissionStallEpisode(task.sourceMetadata);
  if (wip) {
    const age = wipAdmissionStallAgeMs(wip, nowMs);
    const lastAgo = Number.isFinite(Date.parse(wip.lastAt)) ? nowMs - Date.parse(wip.lastAt) : null;
    lines.push(
      `wip-admission episode: code=${wip.code} gate=${wip.gate ?? "not recorded"} readiness=${wip.readinessReason ?? "not recorded"} crossing=${wip.fromColumn}->${wip.toColumn} node=${wip.nodeId} waited=${formatStallFactsWait(age)} since firstAt lastRecord=${lastAgo === null ? "unparseable" : `${formatStallFactsWait(lastAgo)} ago`} stallCount=${wip.stallCount}`,
    );
    if (wip.gate !== undefined) {
      /*
      A gate-named refusal carries the refusing gate's holder set and NO pool counts (RUFU-1059): the
gate that refused was never the pool, so the counts are not reconstructed and the absence is named.
      */
      lines.push(
        `  refusal gate named (${wip.gate}): holder set=${wip.heldBy ? wip.heldBy.slice(0, 5).join(", ") : "not recorded"}; the counts belong to the gate that refused, not to a capacity pool, and no pool counts are recorded.`,
      );
    } else {
      lines.push(
        `  pool: ${wip.poolId ?? "not consulted"} occupants=${wip.occupants ?? "not recorded"} limit=${wip.limit ?? "not recorded"} holders=${wip.heldBy ? wip.heldBy.slice(0, 5).join(", ") : "not recorded"} oldestHolderAge=${wip.oldestHolderAgeMs !== undefined ? formatStallFactsWait(wip.oldestHolderAgeMs) : "not recorded"}`,
      );
    }
  } else {
    lines.push("wip-admission episode: no-episode");
  }

  const starved = readHoldReleaseStarvationEpisode(task.sourceMetadata);
  if (starved) {
    const age = holdReleaseStarvationAgeMs(starved, nowMs);
    const lastAgo = Number.isFinite(Date.parse(starved.lastAt)) ? nowMs - Date.parse(starved.lastAt) : null;
    lines.push(
      `hold-release-starvation episode: code=${starved.code} waited=${formatStallFactsWait(age)} since firstAt lastRecord=${lastAgo === null ? "unparseable" : `${formatStallFactsWait(lastAgo)} ago`} stallCount=${starved.stallCount}`,
    );
  } else {
    lines.push("hold-release-starvation episode: no-episode");
  }

  const planned = readPlanAdmissionStallEpisode(task.sourceMetadata);
  if (planned) {
    /*
    The plan episode has no exported age helper of its own; the elapsed claim is taken from the liveness
    authority's own `waitedMs` when it names this episode, and is otherwise withheld rather than
    recomputed here (the RUFU-1205 contract: no read-time reconstruction).
    */
    const authorityWaited = live?.kind === "plan-admission" && live.firstAt === planned.firstAt ? live.waitedMs : null;
    lines.push(
      `plan-admission episode: code=${planned.code} firstAt=${planned.firstAt} lastAt=${planned.lastAt} stallCount=${planned.stallCount} waited=${authorityWaited === null ? "not measured by an exported authority" : formatStallFactsWait(authorityWaited)}${planned.parkedStatus ? ` parkedStatus=${planned.parkedStatus}` : ""}${planned.uniqueCommitCount !== undefined ? ` uniqueCommitCount=${planned.uniqueCommitCount}` : ""}`,
    );
  } else {
    lines.push("plan-admission episode: no-episode");
  }

  /*
  The vocabulary gap, named out loud: the stall vocabulary (`TaskStallReasonCode`) answers merge and
  planning conditions; a card held by a WIP-admission refusal can legitimately carry no stall code, and
  "no stall" on such a card is not a health claim.
  */
  if (live && !task.stallReason) {
    lines.push(
      "Vocabulary gap: this card is held by admission but carries no stall code. The stall vocabulary names merge and planning conditions, so 'no stall code' here is NOT a health claim.",
    );
  }
  return lines;
}

/** The gates half: required gate states, the merge blocker, and the operator-closure park. */
function renderStallFactsGates(task: Task, gate: ResolvedPreMergeGate): string[] {
  const lines: string[] = [`Gate resolution: ${gate.resolution} (provenance=${gate.provenance})`];
  if (gate.readFailure) {
    lines.push(`Gate read failure: reader=${gate.readFailure.reader} kind=${gate.readFailure.kind}`);
  }
  const required = deriveRequiredPreMergeStepIds(gate);
  if (required === undefined) {
    lines.push("required gates: no identity (the store proved no workflow selection; result-only semantics)");
  } else if (required.size === 0) {
    /* An empty set is not proof of no gates: it is also what a fast-lane route or a prompt-node review
       gate yields, and reading it as "no gates required" would silently release a merge. */
    lines.push("required gates: none resolved (an empty set proves no identity, not the absence of gates)");
  } else {
    for (const gateId of required) {
      const rows = (task.workflowStepResults ?? []).filter((row) => row.workflowStepId === gateId);
      const latest = rows.length ? rows[rows.length - 1] : undefined;
      if (!latest) {
        lines.push(`gate ${gateId}: no result rows (the gate has not run)`);
        continue;
      }
      const bypass = latest.bypassedBy ? ` bypassedBy=${latest.bypassedBy} (operator waiver)` : "";
      lines.push(
        `gate ${gateId}: status=${latest.status} verdict=${latest.verdict ?? "none"}${bypass}${latest.supersededAt ? " superseded (not current evidence)" : ""}${latest.remediationArchivedAt ? " remediation-archived" : ""}`,
      );
    }
  }

  let blocker: string | undefined;
  try {
    blocker = getTaskMergeBlocker(task, {
      reviewColumns: gate.reviewColumns,
      requiredPreMergeStepIds: required,
    });
  } catch {
    lines.push("merge blocker: unknown (the merge authority threw; its answer is not invented here)");
    blocker = undefined;
  }
  lines.push(`merge blocker: ${blocker ?? "none"}`);

  lines.push(
    isTaskParkedAgainstRediscovery(task) && task.externalBlock
      ? `operator-closure park: ${task.externalBlock.origin}/${task.externalBlock.code}`
      : "operator-closure park: none",
  );
  return lines;
}

/** The capacity half: ONE bounded pool sample, rendered verbatim with the honest-absence rule. */
async function renderStallFactsCapacity(task: Task, store: TaskStore): Promise<string[]> {
  const lines: string[] = [];
  const episode = readWipAdmissionStallEpisode(task.sourceMetadata);
  const targetColumn = episode?.poolId ?? episode?.toColumn ?? task.column;
  let settings: Partial<Pick<Settings, "maxConcurrent">> | undefined;
  try {
    const full = await store.getSettings();
    settings = { maxConcurrent: full.maxConcurrent };
  } catch {
    settings = undefined;
  }
  /*
  The safe wrapper is the ONLY legal call form (the call-site ratchet test refuses production callers
  of the raw compute): it owns the wall-clock bound and never rethrows, so a throwing or hanging facts
  provider yields bounded unknowns and cannot reject this tool call.
  */
  const facts = await safeComputeDeferralCapacityGateFacts({
    store,
    settings,
    targetColumn,
    deferredTaskId: task.id,
  });
  lines.push(`Capacity sample (one pool, bounded): target=${targetColumn} (pool=${episode?.poolId ?? "not named by an episode"})`);
  lines.push(`  gate: ${facts.capacityGate}`);
  lines.push(`  used: ${facts.capacityUsed ?? "unknown"} limit: ${facts.capacityLimit ?? "unknown"}`);
  if (facts.capacityHeldBy === undefined) {
    /* RUFU-372: an absent holder list means no holder set was recorded - never an empty pool. */
    lines.push("  holders: not consulted (an absent holder list means no holder set was recorded, never an empty pool)");
  } else if (facts.capacityHeldBy.length === 0) {
    lines.push("  holders: the pool was consulted and the holder set is empty");
  } else {
    lines.push(`  holders: ${facts.capacityHeldBy.slice(0, 5).join(", ")}`);
  }
  lines.push(`  oldestHolderAge: ${facts.capacityOldestHolderAgeMs !== null && facts.capacityOldestHolderAgeMs !== undefined ? formatStallFactsWait(facts.capacityOldestHolderAgeMs) : "not recorded"}`);
  lines.push(
    `  computeOutcome: ${facts.capacityComputeOutcome ?? "not recorded"} storeOutcome: ${facts.capacityStoreOutcome ?? "not recorded"} agentGateError: ${facts.capacityAgentGateError ?? "none"}${facts.capacityStallPhase ? ` stallPhase: ${facts.capacityStallPhase}` : ""}`,
  );
  if (episode?.poolId && facts.capacityGate === "unknown") {
    /* The stale-episode fact, reported as itself and never re-classified (RUFU-393 stalledBefore shape). */
    lines.push(
      `  stale-episode note: the episode names pool ${episode.poolId} but the live gate walk could not classify it against the workflow; treat the episode's pool reference as stale.`,
    );
  }
  return lines;
}

/** The delivery half: opt-in git probes, tri-state, and never a fabricated verdict. */
async function renderStallFactsDelivery(task: Task, rootDir: string | undefined, store: TaskStore): Promise<string[]> {
  if (!rootDir) {
    return ["delivery: not consulted (this lane has no project root)"];
  }
  const branch = task.branch?.trim();
  if (!branch || !task.worktree?.trim()) {
    /* Refuse rather than probe the trunk: a measurement at the wrong repository describes someone else. */
    return ["delivery: refused (the card records no branch/worktree; probing the trunk would describe the wrong repository)"];
  }
  const repoDir = task.worktree!.trim();
  const lines = ["Delivery and branch state (bounded git probes; paths and ref tips are never printed):"];
  const presence = await probeBranchPresence(repoDir, branch);
  lines.push(`branch presence: ${presence}`);
  if (presence !== "absent") {
    let settings: Parameters<typeof resolveIntegrationBranchSync>[1] | undefined;
    try {
      settings = await store.getSettings();
    } catch {
      settings = undefined;
    }
    const integrationBranch = task.baseBranch?.trim() || resolveIntegrationBranchSync(repoDir, settings);
    const ahead = await measureAheadCommitCount({ repoDir, integrationBranch, branch });
    lines.push(`ahead of ${integrationBranch}: ${ahead === null ? "unknown (git could not answer)" : ahead}`);
    /* Behind is the same authority with the roles swapped: commits the integration branch has that the
       card's branch does not. */
    const behind = await measureAheadCommitCount({ repoDir, integrationBranch: branch, branch: integrationBranch });
    lines.push(`behind ${integrationBranch}: ${behind === null ? "unknown (git could not answer)" : behind}`);
    const unmerged = await createUnmergedCommitProbe(repoDir, integrationBranch)(branch);
    lines.push(
      `delivery proof (per-branch patch-equivalence): ${unmerged === null ? "unprobed (a read the verdict needed could not run)" : unmerged === 0 ? "0 - proven delivered" : `${unmerged} commit(s) not proven delivered`}`,
    );
  }
  const assessment = await assessLaneLegs(task);
  if (assessment.refused) {
    lines.push(describeLaneLegRefusal(assessment.code, assessment.repository));
  } else if (assessment.legs.length === 0) {
    lines.push("workspace legs: none (singular card; 'no legs' is not 'materialized')");
  } else {
    for (const leg of assessment.legs) {
      lines.push(
        `  leg ${leg.repository}: classification=${leg.classification} entries=${leg.entryCount ?? "unreadable"} lag=${leg.lag ?? "unknown"}`,
      );
    }
  }
  if (task.branchContext?.assignmentMode === "shared") {
    lines.push(
      `shared-branch-group member: group=${task.branchContext.groupId ?? "not assigned"}; group membership is stated from the row, and no per-member land is claimed here.`,
    );
  }
  return lines;
}

export function createTaskStallFactsTool(store: TaskStore, options: TaskStallFactsToolOptions = {}): ToolDefinition {
  return {
    name: "fn_task_stall_facts",
    label: "Read Stall Facts",
    description:
      "Read-only projection of why a card stands still: withheld-admission episodes, the hydrated stall code, required pre-merge gate states, the merge blocker, and (opt-in) one capacity pool sample and bounded delivery/branch probes. Projection-only: it moves nothing and invents no measurement.",
    parameters: taskStallFactsParams,
    execute: async (_callId: string, params: Static<typeof taskStallFactsParams>) => {
      const sections = normalizeStallFactsSections(params.sections);
      const wantBoard = params.board === true && params.id === undefined;
      const usageText = "Provide id for a single-card projection, or board: true for the board-scoped summary.";
      /*
      The body's own rejection is mapped to the store-error result BEFORE the race, so a store failure
      becomes the same mapped tool result the other read tools return and can never be laundered into
      the wall-clock timeout arm.
      */
      const body: Promise<{ kind: "text"; text: string } | { kind: "store-error"; error: unknown }> = (wantBoard
        ? renderStallFactsBoard(store)
        : params.id !== undefined
          ? renderStallFactsCard(store, params.id, sections, options)
          : Promise.resolve(usageText)
      ).then(
        (text) => ({ kind: "text" as const, text }),
        (error: unknown) => ({ kind: "store-error" as const, error }),
      );
      /*
      The whole answer carries one wall-clock bound; a call that cannot answer says so as `unavailable`
      through the same mapped store-error shape every read tool uses, never as an empty list.
      */
      let timer: ReturnType<typeof setTimeout> | undefined;
      const raced = await Promise.race([
        body,
        new Promise<{ kind: "timeout" }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), STALL_FACTS_WALL_CLOCK_MS);
          if (timer && typeof timer === "object" && "unref" in timer) timer.unref();
        }),
      ]).catch(() => ({ kind: "timeout" as const }));
      if (timer) clearTimeout(timer);
      if (raced.kind === "timeout") {
        return storeErrorResult("Stall facts read", new Error("the read exceeded the tool wall-clock bound"));
      }
      if (raced.kind === "store-error") {
        return storeErrorResult("Stall facts read", raced.error);
      }
      /*
      FNXC:AgentTextCharset RUFU-307 discipline: a payload carrying a non-Latin letter is refused by
      naming code points as U+XXXX, and the offending raw text is never echoed back.
      */
      const findings = fusionCore.findDisallowedAgentTextChars(raced.text);
      if (findings.length > 0) {
        return {
          content: [{
            type: "text" as const,
            text: `ERROR: ${fusionCore.formatAgentTextRejection("stall-facts text", findings)}`,
          }],
          details: { code: "AGENT_TEXT_CHARSET", disallowedCodePoints: findings.map((f) => f.codePoint) },
          isError: true as const,
        };
      }
      return {
        content: [{ type: "text" as const, text: raced.text }],
        details: { board: wantBoard, sections },
      };
    },
  };
}

/** Board scope: exactly one board read, candidate-filtered, capped, zero git/pool/lease calls. */
async function renderStallFactsBoard(store: TaskStore): Promise<string> {
  const { rows } = await readBoardTaskRowsForAgent(store, { includeDone: false });
  const held = rows.filter(hasStallFactsBoardSignal);
  const shown = held.slice(0, STALL_FACTS_BOARD_ROW_CAP);
  const lines = [`Board stall summary (${held.length} held of ${rows.length} active):`];
  if (shown.length === 0) {
    lines.push("No held cards carry a stall signal on this board read.");
  }
  for (const row of shown) {
    const signals: string[] = [];
    if (row.stallReason) signals.push(`stall=${row.stallReason.code}`);
    const wip = readWipAdmissionStallEpisode(row.sourceMetadata);
    if (wip) signals.push(`admission=${wip.code} waited=${formatStallFactsWait(wipAdmissionStallAgeMs(wip))}`);
    if (row.paused === true) signals.push("paused");
    if (row.userPaused === true) signals.push("userPaused");
    if (row.status === "blocked" || row.status === "failed") signals.push(`status=${row.status}`);
    if (typeof row.overlapBlockedBy === "string" && row.overlapBlockedBy) signals.push(`overlap=${row.overlapBlockedBy}`);
    lines.push(`${formatTaskSummaryLine(row)}${signals.length ? ` | ${signals.join(" ")}` : ""}`);
  }
  if (held.length > shown.length) {
    lines.push(`... ${held.length - shown.length} more held card(s) truncated; query a single card with id for its full projection.`);
  }
  /*
  Honest absence for the board shape: the board feed's sourceMetadata allowlist carries the
  WIP-admission episode only, so the other two episode kinds are stated as not carried rather than
  rendered as `no-episode`, which would claim a proven negative the board read never measured.
  */
  lines.push(
    "Board rows carry the hydrated stall code and the WIP-admission episode only. Hold-release-starvation and planning-admission episodes, gate states, capacity, delivery facts, and live-session ownership need a single-card call with id.",
  );
  return trimSemanticToolRead(
    lines.join("\n"),
    "use a single-card call with id for the full projection",
  );
}

/** Single-card scope: one `getTask` read (the same store read `fn_task_show` uses), then the sections. */
async function renderStallFactsCard(
  store: TaskStore,
  id: string,
  sections: Array<"admission" | "gates" | "capacity" | "delivery">,
  options: TaskStallFactsToolOptions,
): Promise<string> {
  /*
  FNXC:StoreErrorShape discipline (STAS-251): only the store's typed not-found may name a missing
  card; anything else the board could not answer is the board being unavailable, because "absent"
  and "unreachable" send an agent in opposite directions.
  */
  let task: Task;
  try {
    task = await store.getTask(id);
  } catch (error) {
    if (!isTaskNotFoundError(error)) {
      throw error;
    }
    return `Task ${id} not found.`;
  }
  const nowMs = Date.now();
  const parts: string[] = renderStallFactsDisposition(task);
  if (sections.includes("admission")) parts.push(...renderStallFactsAdmission(task, nowMs));
  if (sections.includes("gates")) {
    const gate = await resolvePreMergeGateForTask(store, task.id, task.enabledWorkflowSteps);
    parts.push(...renderStallFactsGates(task, gate));
  }
  if (sections.includes("capacity")) parts.push(...(await renderStallFactsCapacity(task, store)));
  if (sections.includes("delivery")) parts.push(...(await renderStallFactsDelivery(task, options.rootDir, store)));
  return trimSemanticToolRead(
    parts.join("\n"),
    "request fewer sections, or use fn_task_show for the card's spec",
  );
}

export function createTaskReadTools(store: TaskStore, options: TaskStallFactsToolOptions = {}): ToolDefinition[] {
  return [createTaskListTool(store), createTaskShowTool(store), createTaskSearchTool(store), createTaskStallFactsTool(store, options)];
}

/**
 * Refuse an agent-authored field that carries a code point outside the operator-visible allowlist, or
 * return `null` when the text is clean.
 *
 * FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307):
 * One refusal shape for every guarded engine surface, so a rejection reads identically whether it came from
 * a task-log line, a mail body, or a memory append, and so no surface can quietly invent its own weaker
 * wording. The message names the offending code points as `U+XXXX` with their indices — never the raw
 * characters, which would put the contamination back in front of the operator that has to read the refusal.
 * It is a TOOL result, not a thrown error: the agent's session survives and it can rewrite and retry.
 *
 * Kept beside `writeTargetErrorResult` (its sibling for the other class of up-front tool refusal) and
 * always called at the top of `execute`, before the first store or file write, so "Nothing was persisted."
 * stays true on every refusing surface.
 */
function agentTextRefusal(field: string, text: string | null | undefined) {
  const findings = fusionCore.findDisallowedAgentTextChars(text);
  if (findings.length === 0) return null;
  return {
    content: [{
      type: "text" as const,
      // The explicit nothing-persisted sentence, not an implication: a caller reading only this result must
      // know no partial write landed, which is the same promise the executor lane's copy makes.
      text: `ERROR: ${fusionCore.formatAgentTextRejection(field, findings)} Nothing was persisted.`,
    }],
    details: { field, code: "AGENT_TEXT_CHARSET", disallowedCodePoints: findings.map((f) => f.codePoint) },
    isError: true as const,
  };
}

/**
 * Create a `fn_task_log` tool that logs an entry for a specific task.
 *
 * @param store - TaskStore for task persistence
 * @param taskId - The task ID to log entries against
 * @returns ToolDefinition for the `fn_task_log` tool
 */
export function createTaskLogTool(store: TaskStore, taskId: string): ToolDefinition {
  return {
    name: "fn_task_log",
    label: "Log Entry",
    description:
      "Log an important action, decision, or issue for this task. " +
      "Use for significant events — not every small step. " +
      "Omit task_id to write the bound card; supply task_id to annotate that card instead.",
    parameters: taskLogParams,
    execute: async (_id: string, params: Static<typeof taskLogParams>) => {
      /*
      FNXC:CrossCardWriteAuth 2026-09-23-22:56:
      RUFU-281: this is the tool from the measured incident — it used to close over the bound card and
      discard a supplied task_id, so the entry landed on the wrong card while the call returned success.
      The target is now resolved (and path-validated) before the store seam, so a named card is honoured
      and an unusable one writes nothing.
      */
      const target = resolveWriteTarget(taskId, params, { toolName: "fn_task_log", disposition: "honours" });
      if (!target.ok) return writeTargetErrorResult(target.refusal);
      /*
      FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): task-log lines are the operator's History tab, and
      this is the surface an executor writes most often. Runs after target resolution (a refusal must not
      leak a code-point lesson about a card the caller was never allowed to touch) and before `logEntry`, so
      a refused entry persists nothing. Agent-authored text is the guarded class; engine-internal log lines
      are machinery and stay unguarded by design.

      FNXC:AgentTextCharset 2026-11-27-22:28 (RUFU-1095): RUFU-307 wired the guard onto `message` only, so
      one write carried two operator-visible fields and policed one of them — measured live 2026-11-18,
      `outcome` reached the History line of RUFU-1093 carrying U+5165/U+53E3 while the identical string in
      `message` on the same call was refused. The invariant is per-FIELD-of-one-write: both agent-authored
      fields of a task-log entry go through this seam, in declared order, first refusal winning, so a
      both-dirty call still answers with `message` and keeps the wording every existing pin asserts.
      `outcome` is optional, and the seam's emptiness rule makes `undefined` and "" non-violations, so an
      omitted result reaches `logEntry` byte-identically — never coerced or trimmed here. Refusal stays a
      tool result (session survives, agent rewrites and retries) and never a card failure, pause or replan;
      already-stored History lines are never rewritten, that repair is the operator's call.
      */
      for (const [field, value] of [["message", params.message], ["outcome", params.outcome]] as const) {
        const refusal = agentTextRefusal(field, value);
        if (refusal) return refusal;
      }

      await store.logEntry(target.taskId, params.message, params.outcome);

      return {
        content: [{ type: "text" as const, text: `Logged: ${params.message}` }],
        details: {},
      };
    },
  };
}

/**
 * Create a `fn_task_log` tool with run context for mutation correlation.
 *
 * @param store - TaskStore for task persistence
 * @param taskId - The task ID to log entries against
 * @param runContext - Optional run context for mutation correlation
 * @param options - `lane`: the session lane this write executes under. Its only production value today is
 *                  `"heartbeat"`, passed by `agent-heartbeat.ts` — see the call-site note in `execute`.
 * @returns ToolDefinition for the `fn_task_log` tool
 */
export function createTaskLogToolWithContext(
  store: TaskStore,
  taskId: string,
  runContext?: RunMutationContext,
  options?: { lane?: AgentLogLane },
): ToolDefinition {
  const writeLane = options?.lane;
  return {
    name: "fn_task_log",
    label: "Log Entry",
    description:
      "Log an important action, decision, or issue for this task. " +
      "Use for significant events — not every small step.",
    parameters: taskLogParams,
    execute: async (_id: string, params: Static<typeof taskLogParams>) => {
      // FNXC:CrossCardWriteAuth 2026-09-23-22:56: RUFU-281 — same target resolution as the plain variant;
      // the run context still attributes the write to this session's run, which is the writer's identity.
      /*
      FNXC:HeartbeatWriteTarget 2026-12-06-00:15 (RUFU-215):
      The two variants STOP sharing the target decision, because sharing it is what handed the heartbeat lane
      authority it was never granted. `honours` is RUFU-281's authority for an EXECUTOR that legitimately
      annotates another card, and this factory is mounted only by `agent-heartbeat.ts`, so a timer tick could
      open any card's History tab and append a line to it. A heartbeat-lane write now resolves through
      `resolveHeartbeatWriteTarget`, which keeps every canonical refusal of the shared seam and drops the
      cross-card arm; the executor-facing plain factory is untouched.
      */
      const target = writeLane === "heartbeat"
        ? resolveHeartbeatWriteTarget(taskId, params, { toolName: "fn_task_log" })
        : resolveWriteTarget(taskId, params, { toolName: "fn_task_log", disposition: "honours" });
      if (!target.ok) return writeTargetErrorResult(target.refusal);
      /*
      FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): the mounted variant needs the same guard as its
      sibling, so guarding only one factory would leave a lane of History writers unchecked.
      (Corrected 2026-11-27, RUFU-1095: this note used to claim `shared-worker-tools.ts` mounts THIS variant.
      It does not — `shared-worker-tools.ts` delegates to the plain `createTaskLogTool`, which
      `executor/run-implementation.ts` and `execution/step-session-executor.ts` put in front of the executor
      and step sessions. This factory is mounted by `agent-heartbeat.ts` for permanent-agent heartbeat runs.)

      FNXC:AgentTextCharset 2026-11-27-22:28 (RUFU-1095): the heartbeat copy guards both agent-authored fields
      of the entry exactly as the plain factory does — `outcome` renders in the same History line the operator
      reads, so a guard on `message` alone left the heartbeat lane's result text unguarded. Same seam, same
      sentence, same order (message first), refusal after target resolution and before `logEntry`; the refusal
      is tool feedback, never a lifecycle failure, and stored lines are not rewritten.
      */
      for (const [field, value] of [["message", params.message], ["outcome", params.outcome]] as const) {
        const refusal = agentTextRefusal(field, value);
        if (refusal) return refusal;
      }

      await store.logEntry(target.taskId, params.message, params.outcome, runContext);

      return {
        content: [{ type: "text" as const, text: `Logged: ${params.message}` }],
        details: {},
      };
    },
  };
}

/*
FNXC:TaskLogsRead 2026-07-16-00:00:
TypeBox defaults are schema metadata, not runtime values. Issue #2149 needs omitted or invalid paging normalized here because an undefined limit reaches TaskStore as an unbounded read.
*/
export function normalizeAgentLogPaging(rawLimit?: unknown, rawOffset?: unknown, defaultLimit = 100): { limit: number; offset: number } {
  const normalizedLimit = rawLimit == null ? defaultLimit : Math.floor(Number(rawLimit));
  const normalizedOffset = rawOffset == null ? 0 : Math.floor(Number(rawOffset));
  return {
    limit: Number.isFinite(normalizedLimit) && normalizedLimit > 0 ? normalizedLimit : defaultLimit,
    offset: Number.isFinite(normalizedOffset) && normalizedOffset >= 0 ? normalizedOffset : 0,
  };
}

/*
FNXC:TaskLogsRead 2026-07-16-00:00:
Issue #2149 requires failure analysis to preserve each persisted log row's chronology. AgentLogEntry has no persisted stream/run boundary, so adjacent text or thinking rows cannot safely be re-glued here: they may be distinct responses from the same agent. The dashboard can group its live render entries using its hidden tool-boundary metadata; this store-only reader must render every persisted row separately.
*/
export interface RenderAgentLogEntriesOptions {
  /** Maximum tool-detail characters per entry; omit to retain the legacy unbounded renderer. */
  detailPreviewMax?: number;
}

function buildAgentLogDetailPreview(detail: string, maximum: number | undefined): string {
  if (maximum === undefined || detail.length <= maximum) return detail;

  let kept = maximum;
  let marker = "";
  for (let iteration = 0; iteration < 3; iteration += 1) {
    const omitted = detail.length - kept;
    marker = `\n[Detail preview truncated: ${omitted} characters omitted. Use detail: "full" with a smaller limit, offset, or type filter to retrieve the complete payload.]`;
    const nextKept = Math.max(0, maximum - marker.length);
    if (nextKept === kept) break;
    kept = nextKept;
  }
  return `${detail.slice(0, kept)}${marker}`;
}

export function renderAgentLogEntries(entries: AgentLogEntry[], options?: RenderAgentLogEntriesOptions): string {
  return entries.map((entry) => formatAgentLogBlock(entry, entry.text, options?.detailPreviewMax)).join("\n\n");
}

function formatAgentLogBlock(entry: AgentLogEntry, text: string, detailPreviewMax?: number): string {
  const agent = entry.agent ? ` (${entry.agent})` : "";
  /*
  FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
  `( executor )` in a row header is the LOGGED ROLE, not attribution — the same conflation that let an idle poll
  pass as a lane's own output in a model's own reading of a card. The lane is appended only when the row carries
  one, so a pre-attribution row renders byte-for-byte as it does today (this string is a tested contract).
  */
  const lane = entry.lane ? ` [lane:${entry.lane}]` : "";
  const detail = entry.detail !== undefined
    ? `\nDetail:\n${buildAgentLogDetailPreview(entry.detail, detailPreviewMax)}`
    : "";
  return `[${entry.timestamp}] ${entry.type}${agent}${lane}\n${text}${detail}`;
}

export type AgentLogReadDetailMode = "preview" | "full";

export interface TaskAgentLogReadTextOptions {
  /** The task whose log this payload describes; required so no payload can be read without knowing its source card. */
  taskId: string;
  total: number;
  limit: number;
  offset: number;
  type?: AgentLogEntry["type"];
  detail?: AgentLogReadDetailMode;
  /**
   * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215): when a lane was excluded, the header says so.
   * `total` is the count of the rows the filter left, and a reader who does not know a filter ran reads that
   * number as the card's whole log — the same misreading that made an 80-row window look like an idle card.
   */
  excludeLane?: AgentLogEntry["lane"];
}

/*
FNXC:TaskLogsRead 2026-08-29-05:00:
FN-253 makes tool detail default-persisted, so all three fn_task_logs_read registrations share this
builder. Preview mode bounds each row before the existing 12,000-character response budget; full mode
is the explicit retrieval escape hatch while the same whole-response narrowing hint remains intact.

FNXC:TaskLogsRead 2026-09-09-15:19:
RUFU-204: the header now names the served task. The prior header carried no task identity, so a poller that
was handed its own log while asking for another card had no visible signal to catch the misdiagnosis. This
is the single producer of the header line across all three registrations — no per-lane copy.
*/
export function buildTaskAgentLogReadText(entries: AgentLogEntry[], options: TaskAgentLogReadTextOptions): string {
  const filter = options.type ? `, type=${options.type}` : "";
  const laneFilter = options.excludeLane ? `, exclude_lane=${options.excludeLane}` : "";
  const header = `Agent log (${options.taskId}): ${entries.length}/${options.total} entries (limit=${options.limit}, offset=${options.offset}${filter}${laneFilter})`;
  /*
   * FNXC:AgentLogDetailSpill 2026-11-06-00:46 (RUFU-340):
   * `detail: "full"` is now a promise the storage layer can keep, so the pre-existing whole-response budget
   * (FNXC:ToolOutputBudget 2026-08-03-06:41) may no longer cut a full-detail payload silently. The bound
   * itself stays — an agent's context is not an unbounded sink — but what it gives up is now honest: WHOLE ROWS
   * are withheld first (newest-first, matching how paging selects the tail) and counted, and only when a single
   * newest row alone exceeds the budget does the response stop inside a payload, and then it names how many
   * characters are missing and where the complete copy lives. Before this card the generic hint ("use a smaller
   * limit, offset, or type filter for more") was the only text, and once one spilled payload passed the budget
   * that advice could not be followed successfully at any limit.
   */
  if (options.detail === "full") {
    return renderFullDetailWithinBudget(header, entries);
  }
  const rendered = entries.length > 0
    ? `${header}\n\n${renderAgentLogEntries(entries, { detailPreviewMax: AGENT_LOG_READ_DETAIL_PREVIEW_MAX })}`
    : `${header}\n\n(no matching log entries)`;
  return trimSemanticToolRead(rendered, "use a smaller limit, offset, or type filter for more");
}

/**
 * Assemble a `detail: "full"` response under the whole-response budget, honestly.
 *
 * FNXC:AgentLogDetailSpill 2026-11-06-00:46 (RUFU-340):
 * Kept rows are the newest that fit, re-joined in chronology so a reader never sees a reordered log — the
 * RUFU-233 per-row chronology rule still holds. Budget arithmetic includes the header and the notice.
 */
function renderFullDetailWithinBudget(header: string, entries: AgentLogEntry[]): string {
  if (entries.length === 0) return `${header}\n\n(no matching log entries)`;

  const blocks = entries.map((entry) => formatAgentLogBlock(entry, entry.text));
  const kept: string[] = [];
  let used = header.length + 2;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    const cost = kept.length === 0 ? block.length : block.length + 2;
    if (kept.length > 0 && used + cost + FULL_DETAIL_WITHHOLD_NOTICE_MIN_ROOM > SEMANTIC_TOOL_READ_MAX_CHARS) break;
    kept.unshift(block);
    used += cost;
  }

  const withheld = blocks.length - kept.length;
  if (withheld === 0 && used <= SEMANTIC_TOOL_READ_MAX_CHARS) return `${header}\n\n${kept.join("\n\n")}`;

  let body = `${header}\n\n${kept.join("\n\n")}`;
  const notices: string[] = [];
  if (withheld > 0) {
    notices.push(`${withheld} older row${withheld === 1 ? "" : "s"} withheld to stay within the ${SEMANTIC_TOOL_READ_MAX_CHARS}-character response budget — every returned row is complete. Re-read with a smaller limit or a larger offset for the rest.`);
  }
  if (body.length > SEMANTIC_TOOL_READ_MAX_CHARS) {
    // One payload larger than the whole budget: the bound still applies, but the cut names its own size.
    const shown = Math.max(0, SEMANTIC_TOOL_READ_MAX_CHARS - FULL_DETAIL_WITHHOLD_NOTICE_MIN_ROOM);
    const missing = body.length - shown;
    body = body.slice(0, shown);
    notices.push(`${missing} characters of the newest row exceed this response budget and are not shown here. The stored row holds the payload complete — narrow with a type filter, or open the task's Raw Logs view.`);
  }
  return `${body}${notices.length > 0 ? `\n\n[${notices.join(" ")}]` : ""}`;
}

/*
FNXC:ReadFailureSurfacing 2026-09-23-17:10:
STAS-256 is the read half of FNXC:WriteFailureSurfacing (see `taskDocumentWriteError` in this file).
`AgentLogger.onToolEnd` records `tool_error` only when the result carries `isError`, so a read that
asked the store and got no answer must fail at the protocol boundary too — otherwise the task log,
the automated review, and replay all record a successful read that never produced data. Every read
helper below therefore composes its failure through the one shared `storeErrorResult` shape, while a
genuine typed miss or an empty result stays an informative success text.
*/
async function readTaskAgentLogs(
  store: TaskStore,
  taskId: string,
  params: { limit?: unknown; offset?: unknown; type?: AgentLogEntry["type"]; detail?: AgentLogReadDetailMode; exclude_lane?: AgentLogEntry["lane"] },
) {
  const { limit, offset } = normalizeAgentLogPaging(params.limit, params.offset);
  const excludeLane = params.exclude_lane;
  try {
    const [entries, total] = await Promise.all([
      store.getAgentLogs(taskId, { limit, offset, type: params.type, ...(excludeLane ? { excludeLane } : {}) }),
      store.getAgentLogCount(taskId, { type: params.type, ...(excludeLane ? { excludeLane } : {}) }),
    ]);
    return {
      content: [{ type: "text" as const, text: buildTaskAgentLogReadText(entries, {
        taskId,
        total,
        limit,
        offset,
        type: params.type,
        detail: params.detail,
        ...(excludeLane ? { excludeLane } : {}),
      }) }],
      details: { taskId, total, limit, offset, type: params.type, ...(excludeLane ? { excludeLane } : {}) },
    };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (err: any) {
    return storeErrorResult(`the agent log for task ${taskId}`, err);
  }
}

/**
 * FNXC:TaskLogsRead 2026-09-09-15:19:
 * RUFU-204 target resolution for the task-bound registration. Precedence: an explicit `task_id` wins, then
 * the `id` alias, then the session's bound card. When both spellings are present and DISAGREE the tool
 * refuses with a typed error naming both values and the bound card rather than silently guessing — a wrong
 * silent pick is the exact defect this card removes.
 */
function resolveTaskLogsReadTarget(
  boundTaskId: string,
  params: { task_id?: unknown; id?: unknown },
): { ok: true; taskId: string } | { ok: false; refusal: string } {
  const explicitTaskId = typeof params.task_id === "string" ? params.task_id : undefined;
  const explicitId = typeof params.id === "string" ? params.id : undefined;
  if (explicitTaskId !== undefined && explicitId !== undefined && explicitTaskId !== explicitId) {
    return {
      ok: false,
      refusal: `ERROR: fn_task_logs_read received conflicting targets (task_id="${explicitTaskId}", id="${explicitId}"); this session is bound to ${boundTaskId}. Provide one target id, or omit both to read the bound card.`,
    };
  }
  return { ok: true, taskId: explicitTaskId ?? explicitId ?? boundTaskId };
}

/**
 * FNXC:TaskLogsRead 2026-07-16-00:00:
 * Issue #2149 requires task-bound agents to read the full persisted agent log to diagnose failures. Runtime paging normalization prevents accidental unbounded reads.
 *
 * FNXC:TaskLogsRead 2026-09-09-15:19:
 * RUFU-204: honor an explicit cross-task target. The operator's evidence directive falsified the original
 * "reads append into the queried card's log" premise (the queried cards' files were untouched; the totals
 * interpolated the poller's own growing log), so there is deliberately NO write path to fix here — the
 * defect is read-resolution: the closure-discarded taskId handed a poller its own log and inverted the
 * fleet's log-freshness stall heuristic. Honoring an explicit id (not a blanket refusal) is required
 * because the standing fleet convention polls OTHER cards' logs from task-bound heartbeats, and the
 * chat/pi surfaces already allow the same cross-task read. An unknown-but-well-formed id keeps returning
 * an empty answer (`0/0 entries` + `(no matching log entries)`), never fabricated rows or a made-up error.
 */
/*
FNXC:CrossCardWriteAuth 2026-09-24-00:45:
RUFU-281 disposition: COMPLIANT, unwired. This read declared its target seam before RUFU-281 existed
(`resolveTaskLogsReadTarget` resolves the omitted-vs-`task_id`-vs-`id` spellings and refuses conflicting or
path-unsafe ids), so it never had the silent-redirect defect and needs no `resolveWriteTarget` call — two
resolution helpers for one question would only invite them to drift.
*/
export function createTaskLogsReadTool(store: TaskStore, taskId: string): ToolDefinition {
  return {
    name: "fn_task_logs_read",
    label: "Read Agent Logs",
    description: "Read a task's persisted agent log with pagination and optional type filtering. Omit task_id to read the card bound to this session; supply task_id (or its id alias) to read another card's log — conflicting or path-unsafe ids are refused, never guessed. Tool detail is previewed per row by default; detail: full lifts the row preview while the whole response stays bounded. Default page size is 100.",
    parameters: taskLogsReadParams,
    execute: async (_id: string, params: Static<typeof taskLogsReadParams>) => {
      const resolved = resolveTaskLogsReadTarget(taskId, params);
      if (!resolved.ok) return { content: [{ type: "text" as const, text: resolved.refusal }], details: {} };
      /*
      FNXC:TaskLogsRead 2026-09-09-15:19:
      RUFU-204: validate the caller-supplied target here, before the store seam, so a task-bound agent gets
      the refusal as payload text and the readers are never invoked. The chat/pi lanes get the identical
      refusal one layer down (the core store op calls the same validator), so a bad id never reaches a
      path join on any lane.
      */
      try {
        fusionCore.assertAgentLogTaskId(resolved.taskId);
      } catch (err) {
        return { content: [{ type: "text" as const, text: `ERROR: ${err instanceof Error ? err.message : String(err)}` }], details: {} };
      }
      return readTaskAgentLogs(store, resolved.taskId, params);
    },
  };
}

/**
 * FNXC:TaskLogsRead 2026-07-16-00:00:
 * Dashboard chat has no ambient task, so Issue #2149 log reads require task_id just like chat task-document tools.
 */
export function createChatTaskLogsReadTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_task_logs_read",
    label: "Read Agent Logs",
    description: "Read a task's persisted agent log with pagination and optional type filtering. Requires task_id. Tool detail is previewed per row by default; detail: full lifts the row preview while the whole response stays bounded. Default page size is 100.",
    parameters: chatTaskLogsReadParams,
    execute: async (_id: string, params: Static<typeof chatTaskLogsReadParams>) => readTaskAgentLogs(store, params.task_id, params),
  };
}

/*
FNXC:TaskDocumentCAS 2026-07-20-11:06:
Task-bound and explicit cross-task publishers share one read-then-CAS contract. They forward optional snake_case expectations without inventing defaults, return revision/hash on success, and expose stale state as a typed error result. Agents must re-read and explicitly rebase; the tool never retries or converts a conflict into success text.
*/
function taskDocumentWriteResult(document: TaskDocument) {
  return {
    content: [{ type: "text" as const, text: `Saved document "${document.key}" (revision ${document.revision}, ${document.contentHash}).` }],
    details: { key: document.key, revision: document.revision, contentHash: document.contentHash },
  };
}

/*
FNXC:WriteFailureSurfacing 2026-09-23-06:50:
STAS-251. AgentLogger.onToolEnd records a call as `tool_error` only when the result carries
isError; without it the task log — and every automated reader of it, including review and
replay — records a row that was never written. A mutating tool whose write did not commit
therefore has to fail at the protocol boundary, not merely in prose. The same rule applies to
every other failed-write branch in these tools (prompt write, file-scope add, artifact
register, agent delete, task assign, message send).
*/
function taskDocumentWriteError(error: unknown, key: string, taskId?: string) {
  if (error instanceof fusionCore.TaskDocumentPreconditionFailedError) {
    return {
      content: [{ type: "text" as const, text: `ERROR: Document "${key}" changed; re-read it and explicitly rebase before writing.` }],
      details: { ...error.toDetails() },
      isError: true,
    };
  }
  return storeWriteFailure(`the document "${key}"${taskId ? ` for task ${taskId}` : ""}`, error);
}

/**
 * Create a `fn_task_document_write` tool that stores a named task document.
 *
 * @param store - TaskStore for task document persistence
 * @param taskId - The task ID to write documents against
 * @returns ToolDefinition for the `fn_task_document_write` tool
 */
export function createTaskDocumentWriteTool(store: TaskStore, taskId: string): ToolDefinition {
  return {
    name: "fn_task_document_write",
    label: "Write Document",
    description:
      "Save a named document for this task. Read first, then pass expected_revision and/or expected_content_hash for safe CAS publication; stale writes fail and require an explicit rebase. "
      + "Omit task_id to write the bound card; supply task_id to document that card instead.",
    parameters: taskDocumentWriteParams,
    execute: async (_id: string, params: Static<typeof taskDocumentWriteParams>) => {
      /*
      FNXC:CrossCardWriteAuth 2026-09-23-22:56:
      RUFU-281: documents are a write surface, so this lane resolves its target the same way the chat lane
      (which requires task_id outright) does. The CAS preconditions are unchanged — the target decision and
      the stale-write guard are independent guarantees.
      */
      const target = resolveWriteTarget(taskId, params, { toolName: "fn_task_document_write", disposition: "honours" });
      if (!target.ok) return writeTargetErrorResult(target.refusal);

      const input: TaskDocumentCreateInput = {
        key: params.key,
        content: params.content,
        author: params.author || "agent",
        ...(params.expected_revision !== undefined ? { expectedRevision: params.expected_revision } : {}),
        ...(params.expected_content_hash !== undefined ? { expectedContentHash: params.expected_content_hash } : {}),
      };

      try {
        const document: TaskDocument = await store.upsertTaskDocument(target.taskId, input);
        return taskDocumentWriteResult(document);
      } catch (error: unknown) {
        return taskDocumentWriteError(error, params.key);
      }
    },
  };
}

/**
 * Create a `fn_task_document_read` tool that reads task-scoped documents.
 *
 * @param store - TaskStore for task document reads
 * @param taskId - The task ID to read documents from
 * @returns ToolDefinition for the `fn_task_document_read` tool
 */
export function createTaskDocumentReadTool(store: TaskStore, taskId: string): ToolDefinition {
  return {
    name: "fn_task_document_read",
    label: "Read Document",
    description:
      "Read a named document for this task, or list all documents when no key is provided. Omit task_id to read the bound card; supply task_id (or its id alias) to read another card — conflicting or path-unsafe ids are refused, never guessed.",
    parameters: taskDocumentReadParams,
    execute: async (_id: string, params: Static<typeof taskDocumentReadParams>) => {
      // FNXC:CrossCardWriteAuth 2026-09-23-22:56: RUFU-281 — read parity with fn_task_logs_read (RUFU-204).
      const target = resolveWriteTarget(taskId, params, { toolName: "fn_task_document_read", disposition: "honours" });
      if (!target.ok) return writeTargetErrorResult(target.refusal);
      return readTaskDocuments(store, target.taskId, params.key);
    },
  };
}

/*
FNXC:WorktreeDependencies 2026-08-29-06:59:
Planner dependency resolutions are durable only when Fusion itself observed the command result. The
planning-only tool below runs in the pinned task worktree through the sandbox-routed command seam;
planner prose or a shell claim cannot mark an install as successful. A reasoned `none` is limited to
unrecognised evidence, while Plan Review remains the bounded blocker for unresolved readiness.
*/
export function createInstallWorktreeDependenciesTool(
  store: TaskStore,
  taskId: string,
  options: {
    rootDir: string;
    runConfiguredCommand: DependencyCommandRunner;
    getSettings: () => Promise<Settings>;
    runContext?: RunMutationContext;
    taskEnv?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  },
): ToolDefinition {
  const errorResult = (message: string) => ({
    content: [{ type: "text" as const, text: `ERROR: ${message}` }],
    details: {},
    isError: true,
  });
  const tail = (value: string, max = 2_000) => value.length <= max ? value : `…${value.slice(-max)}`;

  return {
    name: "fn_install_worktree_dependencies",
    label: "Install Worktree Dependencies",
    description:
      "Run a planner-selected dependency install through Fusion, or record a reasoned no-install decision. " +
      "Plan Review will continue to request revision until dependency readiness is durable.",
    parameters: installWorktreeDependenciesParams,
    execute: async (_id: string, params: Static<typeof installWorktreeDependenciesParams>) => {
      /*
      FNXC:CrossCardWriteAuth 2026-09-23-22:56:
      RUFU-281: this tool runs an install in the bound card's acquired worktree and records dependency
      readiness on the bound card. A foreign card's worktree is not this session's checkout, so honouring a
      named target would execute this session's command against another card's workspace AND attribute that
      card's readiness to this run. Refuse before the worktree is read.
      */
      const writeTargetRefusal = guardBoundWriteTarget(taskId, params, "fn_install_worktree_dependencies");
      if (writeTargetRefusal) return writeTargetRefusal;
      const task = await store.getTask(taskId);
      if (!task) return errorResult(`Task ${taskId} no longer exists.`);
      const workspaceRepos = (await fusionCore.loadWorkspaceConfig(options.rootDir))?.repos ?? [];
      const requestedRepository = params.repository?.trim();
      let worktreePath: string | undefined;
      let repositoryLabel: string | undefined;
      if (workspaceRepos.length > 0) {
        if (workspaceRepos.length > 1 && !requestedRepository) {
          return errorResult("repository is required for a workspace with multiple configured repositories.");
        }
        if (workspaceRepos.length === 1 && requestedRepository && requestedRepository !== workspaceRepos[0]) {
          return errorResult(`Unknown workspace repository: ${requestedRepository}`);
        }
        const repository = requestedRepository ?? workspaceRepos[0]!;
        if (!workspaceRepos.includes(repository)) return errorResult(`Unknown workspace repository: ${repository}`);
        worktreePath = task.workspaceWorktrees?.[repository]?.worktreePath;
        repositoryLabel = repository;
      } else {
        if (requestedRepository) return errorResult("repository is only valid for a configured workspace task.");
        worktreePath = task.worktree;
      }
      if (!worktreePath || !existsSync(worktreePath)) {
        return errorResult(`No acquired task worktree is available${repositoryLabel ? ` for ${repositoryLabel}` : ""}.`);
      }

      const settings = await options.getSettings();
      if (params.action === "none") {
        const reason = params.reason?.trim();
        if (!reason) return errorResult("reason is required for action=none.");
        const readiness = recordPlannerDependencyResolution({
          worktreePath,
          action: "none",
          reason,
          settings,
        });
        await store.logEntry(
          taskId,
          `Planner recorded no dependency install step${repositoryLabel ? ` [${repositoryLabel}]` : ""}`,
          reason,
          options.runContext,
        );
        return {
          content: [{ type: "text" as const, text: `Recorded no-install resolution${repositoryLabel ? ` for ${repositoryLabel}` : ""}. Readiness: ${readiness.readiness}.` }],
          details: { readiness: readiness.readiness },
        };
      }

      const command = params.command?.trim();
      if (!command) return errorResult("command is required for action=install.");
      let result: DependencyCommandResult;
      try {
        result = await options.runConfiguredCommand(
          command,
          worktreePath,
          DEPENDENCY_INSTALL_COMMAND_TIMEOUT_MS,
          options.taskEnv ?? process.env,
        );
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        result = {
          stdout: "",
          stderr: "",
          exitCode: null,
          signal: null,
          bufferExceeded: false,
          timedOut: false,
          spawnError: error instanceof Error ? error : new Error(String(error)),
        };
      }
      const readiness = recordPlannerDependencyResolution({
        worktreePath,
        action: "install",
        command,
        result,
        settings,
      });
      const succeeded = !result.spawnError && !result.timedOut && result.exitCode === 0;
      const output = tail([result.stdout ?? "", result.stderr ?? "", typeof result.spawnError === "string" ? result.spawnError : result.spawnError?.message ?? ""]
        .filter(Boolean)
        .join("\n"));
      await store.logEntry(
        taskId,
        `Planner dependency install${repositoryLabel ? ` [${repositoryLabel}]` : ""} ${succeeded ? "completed" : "failed"}`,
        output || `Exit code: ${result.exitCode ?? "unknown"}`,
        options.runContext,
      );
      return {
        content: [{
          type: "text" as const,
          text: `${succeeded ? "Dependency install completed" : "Dependency install failed"}${repositoryLabel ? ` for ${repositoryLabel}` : ""}. Exit code: ${result.exitCode ?? "unknown"}. Readiness: ${readiness.readiness}.${output ? `\n${output}` : ""}`,
        }],
        details: { exitCode: result.exitCode, readiness: readiness.readiness },
        ...(succeeded ? {} : { isError: true }),
      };
    },
  };
}

/**
 * FNXC:WorkflowReviewers 2026-07-01-13:22:
 * Plan Review inline fixes must be able to rewrite the task's authoritative PROMPT.md, but that pre-execution reviewer should not need general source-file write tools. Route the write through TaskStore so existing PROMPT.md validation, task directory placement, and task.json sync remain the single persistence path.
 */
/*
FNXC:PlanPromptWriteRefusal 2026-10-14-10:04 (RUFU-651):
`fn_task_prompt_write` can decline a spec write for these reasons that are NOT store outages: the
planning generation was reset under the attempt, the submitted Markdown has unparseable `### Step N:`
headings, the submitted document repeats a lockable section outside the fenced operator-request region
(`duplicated-prompt-section`, RUFU-536), or the authoritative read-back does not match what was
submitted. Until now all of them fell
into this tool's catch-all `storeErrorResult`, so the planner was told "the board recorded nothing,
retry the call" — and `tool-store-errors.ts`' own STAS-251 note says a refusal dressed as an outage
is the lie that teaches agents to retry something that will never succeed.

This is the failure signature of `STUCK_LOOP_EXHAUSTED` cards whose planner ran many sessions and
wrote nothing: each attempt was refused, each refusal was reported as an outage, and nothing on the
card recorded that a refusal happened at all, so triage could only blame the planner for "not
updating PROMPT.md". A refusal now keeps a typed reason, is returned in refusal shape, and is
reported once per attempt through `onWriteRefused` so the caller can attribute the attempt correctly.
A genuine store failure still takes the unchanged outage path below.
*/
export type PlanPromptWriteRefusalReason =
  | "planning-reset-fenced"
  | "invalid-step-headings"
  | "missing-implementation-steps"
  | "invalid-plan-premises"
  | "duplicated-prompt-section"
  | "prompt-read-back-mismatch"
  | "prompt-shrink-rejected"
  /*
  FNXC:PromptWriteStaging 2026-11-30-07:40 (RUFU-1067):
  The staged channel's own refusals. Each is a refusal with a remedy the planner can perform, never an
  outage to retry: `staging-unavailable` names a store with no CAS document seam (the remedy is the
  single-call path, which still exists), `staged-append-without-buffer` names a buffer that is not open
  (re-`start`), `staged-over-byte-ceiling` names a body that grew past the declared bound (the remedy is
  a smaller specification, NOT more parts), and `staged-base-drifted` names the one condition that must
  never be published over — the durable spec moved while the parts were arriving, so the assembled body
  is no longer a revision of what is on disk. `content-required` is the schema consequence of `commit`
  carrying no body: every other shape still needs the string.
  */
  | "content-required"
  | "staging-unavailable"
  | "staged-append-without-buffer"
  | "staged-over-byte-ceiling"
  | "staged-base-drifted";

export class PlanPromptWriteRefusalError extends Error {
  constructor(readonly reason: PlanPromptWriteRefusalReason, detail: string) {
    super(detail);
    this.name = "PlanPromptWriteRefusalError";
  }
}

const PLAN_PROMPT_WRITE_REFUSAL_GUIDANCE: Record<PlanPromptWriteRefusalReason, string> = {
  "planning-reset-fenced":
    "Do not retry: this planning attempt was superseded by a task reset and a newer generation owns the spec.",
  "invalid-step-headings":
    "Nothing was persisted. Fix the plan Markdown so every `### Step N:` heading parses, then submit the complete PROMPT.md again.",
  /*
  FNXC:PlanArtifactIntegrity 2026-11-13-02:36 (RUFU-693):
  A plan whose headings never yield a step publishes as an approved spec and then dies at the graph's
  `parse` node, terminalizing the card in the execution lane (measured on RUFU-518: 0 `### Step` headings,
  55 overseer retries in one day, branch + worktree + file-scope lease held the whole time). The guidance
  must name the shape to add and must NOT point at a generic write tool: the plan is published only
  through this seam, and a planner sent to `write` leaves the board with a PROMPT.md the graph cannot run.
  It must also not read as an outage to retry with the same bytes.
  */
  "missing-implementation-steps":
    "Nothing was persisted: the submitted plan produces zero executable steps, so the board would publish it and the graph would immediately fail it at the parse node. Rewrite the COMPLETE plan including `## Steps` with `### Step N: <title>` headings (a heading without a colon and a title is not a step), then call `fn_task_prompt_write` again with the full document. Only if this card genuinely produces no code, declare `**No commits expected:** true` instead. Do not use a generic file-write tool: PROMPT.md is published through this tool only.",
  /*
  FNXC:PlanPremiseGrammar 2026-11-24-02:29 (RUFU-1151):
  A `## Plan Premises` section whose lines are not `- {JSON object}` bullets is refused HERE rather than
  at the release door. Measured 2026-11-21: RUFU-1100 (a prose sentence directly after the heading) and
  RUFU-1148 (every premise wrapped in backticks) were both authored by the planner, both published as
  ready-looking `todo` cards with `status` null and no `error`, and the only trace of the cause was one
  History sentence written by `checkPlanPremises` — hours and one board decision after the bytes existed.

  The guidance therefore has to be fixable in the turn that received it: it says nothing persisted, quotes
  the parser's reason and its own `Plan Premises line N` sentence (both ride the refusal `detail` above
  this string, not a restatement here), names the bullets-only shape, and points at a re-submission of the
  COMPLETE document through THIS tool. It must not read as an outage to retry with the same bytes, and it
  must not send the planner to a generic file-write tool — PROMPT.md is published through this seam only
  (RUFU-693's rule, which applies identically here).
  */
  "invalid-plan-premises":
    `Nothing was persisted: the \`## Plan Premises\` section cannot be parsed, so every fact in it is unverifiable and the release door would refuse this card when it tried to start. Fix the SHAPE of the section — each non-blank line between \`## Plan Premises\` and the next \`##\` heading must be exactly one \`- {"kind":"file-exists","path":"src/a.ts"}\` bullet, with no backticks around the bullet and no shell command inside the section; ${PLAN_PREMISES_BULLETS_ONLY_RULE}. Then call \`fn_task_prompt_write\` again with the COMPLETE document. Do not use a generic file-write tool: PROMPT.md is published through this tool only.`,
  /*
  FNXC:PromptSpecIntegrity 2026-11-11-07:05 (RUFU-536):
  The store refuses a submission that carries one section twice, and the planner must hear it as a
  refusal with an instruction, not an outage to retry. The one legal place for a second copy of a
  lockable heading is inside the fenced region that quotes the operator's own request — outside it,
  one heading means one generation, and the board's step list is built from exactly that reading.
  */
  "duplicated-prompt-section":
    "Nothing was persisted. The submitted specification repeats a section outside the fenced operator-request block, so the board could not tell which generation is current. Publish one generation of each section: fold the older copy's decisions into the current one, or leave the older copy inside the fenced region that quotes the operator's request, then submit the complete PROMPT.md again.",
  "prompt-read-back-mismatch":
    "Nothing verifiable was persisted: the authoritative PROMPT.md does not match the content submitted. Report this instead of assuming the plan published.",
  /*
  FNXC:PromptWriteIntegrity 2026-11-11-22:52 (RUFU-534):
  The store refused to overwrite an accepted spec with a materially smaller one. A model that truncated
  its own tool-call argument sends back a truncated string, so read-back verification (which only proves
  landed == submitted) stays silent; this refusal is the sole signal that the SPEC shrank. Never retry with
  a shorter body: re-issue the complete specification. The refusal names the largest durable copy so the
  planner can recover content it lost rather than re-refusing.
  */
  "prompt-shrink-rejected":
    "Nothing was persisted: the submitted specification is materially smaller than the accepted spec, so the store kept the larger version as the recovery source. Do NOT retry with the shorter text. Re-issue the COMPLETE specification; if the previous body was lost from your context, recover it from the named task document revision.",
  "content-required":
    "Nothing was persisted: `content` is required for every call except `stage: \"commit\"`, which publishes what the staging buffer already holds. Re-issue with the body, or with `stage: \"commit\"` if the parts are already staged.",
  "staging-unavailable":
    "Nothing was persisted: this board stores no task-document revision chain, so the staged channel has nowhere to accumulate parts. Publish the document in one call with `content` and no `stage`.",
  "staged-append-without-buffer":
    "Nothing was persisted: no staging buffer is open on this card, so the part you sent has nothing to attach to. Call `fn_task_prompt_write` with `stage: \"start\"` and the first part, then `append` the rest, then `commit`.",
  "staged-over-byte-ceiling":
    "Nothing was persisted: the staged body passed the declared staging ceiling, so it cannot be assembled here. This is not a reason to send more parts — a document this large is either genuinely oversized (write a specification the executor can read) or was assembled wrong (re-`start` and send each part exactly once).",
  "staged-base-drifted":
    "Nothing was persisted: this card's durable PROMPT.md changed after the staging buffer was opened, so the assembled body is a revision of bytes that no longer exist and publishing it would clobber the newer spec. Read the current PROMPT.md, re-`start` a buffer over it, and re-send the parts.",
};

function planPromptWriteRefusalResult(
  taskId: string,
  reason: PlanPromptWriteRefusalReason,
  detail: string,
  /** Classification counts for the operator, never plan text. */
  extraDetails?: Record<string, unknown>,
) {
  return {
    content: [{
      type: "text" as const,
      // A refusal names its own reason and never claims the board was unreachable.
      text: `ERROR: PROMPT.md plan write for ${taskId} refused (${reason}): ${detail} ${PLAN_PROMPT_WRITE_REFUSAL_GUIDANCE[reason]}`,
    }],
    details: { code: "PLAN_PROMPT_WRITE_REFUSED", refusal: reason, ...(extraDetails ?? {}) },
    isError: true,
  };
}

/*
FNXC:PlanArtifactIntegrity 2026-11-13-02:36 (RUFU-693):
Whether a submitted plan is REQUIRED to carry executable steps is one question with three askers:
triage's recovery guard, the graph's `parse-steps` node, and this writer. The predicates themselves live
in `@fusion/core` (Step 2); what stays here is the card-and-workflow exemption list, because only the
writer can see the row it is about to publish. Every failure to gather a fact is FAIL-OPEN: an unreadable
row, an unreadable IR, or an unresolvable workflow must never refuse a plan, because refusing on missing
evidence would withhold a legitimate spec -- and the graph's own `missing-implementation-steps` disposition
(Step 4) is the safety net for anything this guard lets through. The deliberate FAIL-CLOSED case is the
step count itself, which `promptLacksRequiredImplementationSteps` answers.
*/
async function submissionRequiresExecutableSteps(
  store: TaskStore,
  taskId: string,
  content: string,
): Promise<boolean> {
  let task: Awaited<ReturnType<TaskStore["getTask"]>>;
  try {
    task = await store.getTask(taskId);
  } catch {
    return false;
  }
  if (!task) return false;
  if (task.noCommitsExpected === true) return false;
  if (fusionCore.isFastExecutionMode(task)) return false;
  if (fusionCore.promptDeclaresNoCommitsExpected(content)) return false;
  // A `DUPLICATE: <id>` redirect owns its own path and carries no steps by design.
  if (fusionCore.resolveExplicitDuplicateMarker(content, task.title ?? "").marker) return false;
  if (!fusionCore.promptLacksRequiredImplementationSteps(content)) return false;
  /*
  FNXC:PromptWriteIntegrity 2026-11-13-05:10 (RUFU-693):
  A truncated tool-call argument usually loses its `### Step` headings along with its tail, so refusing on
  shape ahead of the store's shrink guard would answer RUFU-534's worst case with "add steps" instead of the
  recovery pointer at the largest durable copy -- advice that invites exactly the retry that loses content.
  The decision is taken through the SAME policy the store applies (`isMaterialPromptShrink`, not a second
  copy of the rule): when that policy says the write would be refused as a material shrink, this guard stands
  down and lets the store's typed refusal be the answer the operator sees.
  */
  if (fusionCore.isMaterialPromptShrink(
    fusionCore.promptByteLength((task as { prompt?: string | null }).prompt ?? ""),
    Buffer.byteLength(content, "utf8"),
  )) {
    return false;
  }
  let ir: Awaited<ReturnType<typeof fusionCore.resolveWorkflowIrForTask>> | undefined;
  try {
    ir = await fusionCore.resolveWorkflowIrForTask(store, taskId);
  } catch {
    return false;
  }
  if (!ir) return false;
  /*
  FNXC:PlanArtifactIntegrity 2026-11-13-05:10 (RUFU-693):
  Honest absence (RUFU-372's rule for capacity facts, applied here): a store that cannot be ASKED which
  workflow the card selected resolves to the built-in default, and that default requires steps -- so a
  refusal here would be a verdict about a workflow nobody confirmed the card is running. Absence of the
  reader is therefore not evidence of a step-requiring workflow; it is the absence of a question. Refuse
  only on evidence actually gathered. This does NOT silence the real lane: `TaskStore` implements the sync
  reader itself (`packages/core/src/store.ts` `getTaskWorkflowSelection`, with `...Async` beside it), so a
  production store always answers and only probe-shaped fakes stand down.
  */
  if (typeof (store as { getTaskWorkflowSelection?: unknown }).getTaskWorkflowSelection !== "function") {
    return false;
  }
  return ir.nodes.some((node) => (
    node.kind === "parse-steps"
    && (node.config?.artifact === undefined || node.config.artifact === "PROMPT.md")
    && node.config?.parser === "step-headings"
    && node.config?.requireStepsUnlessNoCommits === true
  )) === true;
}

/*
FNXC:PlanArtifactIntegrity 2026-11-13-02:36 (RUFU-693):
The card must not learn about a refused plan only from a tool result the planner may never relay, so the
refusal writes one durable History line -- counts and the reason only, never plan text. Deduped per
(card, reason, byte count) through `logEntryOnce`; the duck-typed `logEntry` fallback stays on the same
path because `logEntry` emits `task:updated` unconditionally (RUFU-382), and a store without the once-seam
must still narrate the refusal rather than lose it.

FNXC:PlanPremiseGrammar 2026-11-24-02:29 (RUFU-1151):
The notice is now one shared helper over a caller-built `{ action, dedupeKey }` pair instead of a
hard-coded pair, because the premise-grammar refusal needs the same durability guarantee and a second
copy of this try/once-or-logEntry/fallback ladder is how the two refusals' notices drift apart. Each
caller still owns its own action text and its own dedupe key, so the long-standing
`missing-implementation-steps` key shape is unchanged; the new premise key buckets per PARSER reason
(`invalid-line` / `invalid-json` / `invalid-premise`) rather than per byte count, because the parser's
refusal is a property of the shape and repeating it for every retyped byte count is noise.
*/
async function recordPlanWriteRefusalNotice(
  store: TaskStore,
  taskId: string,
  notice: { readonly action: string; readonly dedupeKey: string },
): Promise<void> {
  try {
    if (typeof store.logEntryOnce === "function") {
      await store.logEntryOnce(taskId, { action: notice.action, dedupeKey: notice.dedupeKey, windowMs: 6 * 60 * 60 * 1000 });
      return;
    }
    await store.logEntry(taskId, notice.action);
  } catch {
    // The refusal stands on its own; a History write must never become a lifecycle dependency.
  }
}

/*
FNXC:PlanPremiseGrammar 2026-11-24-02:29 (RUFU-1151):
One question, asked of the bytes this tool is about to publish: does the submitted document carry a
`## Plan Premises` section that cannot be parsed? The verdict comes from the SAME detector
`validateGeneratedPrompt` reports (spec-validation/plan-premise-grammar.ts), so a spec cannot pass one
seam and fail the other.

Absence and emptiness are NOT refusals here — `detectUnparseablePlanPremises` answers null for
`missing-section` and `empty-section`, copying the release door's RUFU-246 pass-through rather than the
parser's strictness. Refusing them would withhold every premises-free plan this writer has ever accepted.

The one stand-down is a material shrink, decided through the SAME `isMaterialPromptShrink` comparison
`submissionRequiresExecutableSteps` uses for the same reason: a truncated tool-call argument cuts a
bullet mid-JSON, which reads as `invalid-json`, and answering that with "fix your bullet shape" invites
exactly the shorter retry that loses the spec. The store's `prompt-shrink-rejected` refusal carries the
recovery pointer at the largest durable copy and is the more actionable answer, so this guard yields to
it. Any FAILURE to read the row also stands down (fail-open: no evidence gathered, no verdict), while a
proven absent row is evidence that no prior spec exists and therefore cannot be shrunk -- so it refuses.
*/
async function submissionHasUnparseablePlanPremises(
  store: TaskStore,
  taskId: string,
  content: string,
): Promise<PlanPremiseGrammarFinding | null> {
  const finding = detectUnparseablePlanPremises(content);
  if (!finding) return null;
  let priorPrompt: string | null | undefined;
  try {
    const task = await store.getTask(taskId);
    priorPrompt = (task as { prompt?: string | null } | null)?.prompt;
  } catch {
    return null;
  }
  if (fusionCore.isMaterialPromptShrink(
    fusionCore.promptByteLength(priorPrompt ?? ""),
    Buffer.byteLength(content, "utf8"),
  )) {
    return null;
  }
  return finding;
}

/**
 * Document key the staged `fn_task_prompt_write` channel accumulates under. Deliberately NOT `plan`:
 * `plan` is the authoritative-spec mirror every recovery path reads, and a half-assembled body sitting
 * under that key would be read as a real specification by `describeUnwrittenPlanArtifact`'s fallback and
 * by `mirrorPlanToProjectDb`'s identity check.
 */
export const PROMPT_STAGING_DOCUMENT_KEY = "prompt-staging";

/*
FNXC:PromptWriteStaging 2026-11-30-07:40 (RUFU-1067):
A code-owned ceiling, not a setting — the same reason RUFU-965 gave for the memory write ceiling: a knob
here hands the escape hatch back to the writer that just proved it cannot self-limit. Sized well above
the largest specification this repository has ever carried (the motivating document measured 59 973 B) so
the bound catches an assembled-wrong body, not a large-but-real plan. Exceeding it refuses the APPEND, so
no partial state is ever published.
*/
export const PROMPT_STAGING_MAX_BYTES = 2_000_000;

interface StagedPromptBuffer {
  /** `computeSpecFingerprint` of the durable PROMPT.md at the moment `start` opened the buffer. */
  readonly baseFingerprint: string;
  /** Parts received so far, concatenated in order. */
  readonly body: string;
  /** Revision the next CAS write must name. */
  readonly revision: number;
}

/** Reads the open staging buffer, or `null` when no buffer is open (absent document counts as absent). */
async function readPromptStagingBuffer(store: TaskStore, taskId: string): Promise<StagedPromptBuffer | null> {
  if (typeof store.getTaskDocument !== "function") return null;
  const document = await store.getTaskDocument(taskId, PROMPT_STAGING_DOCUMENT_KEY).catch(() => null);
  if (!document || typeof document.content !== "string") return null;
  const baseFingerprint = document.metadata?.baseSpecFingerprint;
  if (typeof baseFingerprint !== "string" || baseFingerprint.length === 0) return null;
  return { baseFingerprint, body: document.content, revision: document.revision };
}

/**
 * Best-effort buffer clear. A staging buffer that outlives its episode is worse than no buffer: the next
 * `append` would attach to a body whose base spec no longer exists, which is the `staged-base-drifted`
 * case arriving silently. Every terminal outcome therefore clears it, and a failed clear is swallowed
 * because the refusal it follows is the fact that matters.
 */
async function clearPromptStagingBuffer(store: TaskStore, taskId: string): Promise<void> {
  try {
    if (typeof store.deleteTaskDocument === "function") {
      await store.deleteTaskDocument(taskId, PROMPT_STAGING_DOCUMENT_KEY);
      return;
    }
    if (typeof store.upsertTaskDocument === "function") {
      const open = await readPromptStagingBuffer(store, taskId);
      if (!open) return;
      await store.upsertTaskDocument(taskId, {
        key: PROMPT_STAGING_DOCUMENT_KEY,
        content: "",
        author: "agent",
        metadata: {},
        expectedRevision: open.revision,
      });
    }
  } catch {
    // Cleared best-effort; the next `start` overwrites whatever survived.
  }
}

/*
FNXC:PromptWriteStaging 2026-11-30-07:40 (RUFU-1067):
The `start` / `append` half of the staged channel. Neither arm publishes anything — they only accumulate.
The engine does the concatenation (`stored + incoming`) under the CAS revision it just read, so the model
never has to re-read and re-emit what it already sent, which is the whole point: a planner that cannot
emit 60 KB in one message cannot re-emit 60 KB plus a new part either. `start` records the durable spec's
fingerprint as the staged base, which is what makes `commit`'s drift check possible.
*/
async function stagePromptWriteBody(
  store: TaskStore,
  taskId: string,
  stage: "start" | "append",
  content: string | undefined,
  runContext?: RunMutationContext,
) {
  if (typeof content !== "string") {
    return planPromptWriteRefusalResult(
      taskId,
      "content-required",
      `stage "${stage}" requires a string \`content\` part`,
    );
  }
  if (typeof store.upsertTaskDocument !== "function" || typeof store.getTaskDocument !== "function") {
    return planPromptWriteRefusalResult(
      taskId,
      "staging-unavailable",
      "this store exposes no task-document revision chain to accumulate parts in",
    );
  }

  const partBytes = Buffer.byteLength(content, "utf8");
  if (partBytes > PROMPT_STAGING_MAX_BYTES) {
    return planPromptWriteRefusalResult(
      taskId,
      "staged-over-byte-ceiling",
      `one part is ${partBytes} B and the staging ceiling is ${PROMPT_STAGING_MAX_BYTES} B`,
      { stagedBytes: partBytes, stagingCeilingBytes: PROMPT_STAGING_MAX_BYTES },
    );
  }

  const open = stage === "append" ? await readPromptStagingBuffer(store, taskId) : null;
  if (stage === "append" && !open) {
    return planPromptWriteRefusalResult(taskId, "staged-append-without-buffer", "no staging buffer is open on this card");
  }
  const assembled = open ? open.body + content : content;
  const assembledBytes = Buffer.byteLength(assembled, "utf8");
  if (assembledBytes > PROMPT_STAGING_MAX_BYTES) {
    return planPromptWriteRefusalResult(
      taskId,
      "staged-over-byte-ceiling",
      `the staged body would be ${assembledBytes} B and the staging ceiling is ${PROMPT_STAGING_MAX_BYTES} B`,
      { stagedBytes: assembledBytes, stagingCeilingBytes: PROMPT_STAGING_MAX_BYTES },
    );
  }

  let baseFingerprint: string;
  if (open) {
    baseFingerprint = open.baseFingerprint;
  } else {
    // The staged base is the durable spec `start` saw. Read through the same fingerprint helper the
    // planning lane and the owner sweep use, so `commit` cannot disagree with them about "same bytes?".
    let durablePrompt = "";
    try {
      durablePrompt = (await store.getTask(taskId))?.prompt ?? "";
    } catch {
      // Fail-open on the read: an unreadable row means no proven base, and `start` must still be able to
      // open a buffer (the drift check at `commit` re-measures the durable side either way).
      durablePrompt = "";
    }
    baseFingerprint = computeSpecFingerprint(durablePrompt);
  }

  try {
    await store.upsertTaskDocument(taskId, {
      key: PROMPT_STAGING_DOCUMENT_KEY,
      content: assembled,
      author: runContext?.agentId ?? "agent",
      metadata: { baseSpecFingerprint: baseFingerprint },
      // CAS over the revision just read: a concurrent append from a second session is refused rather
      // than silently interleaved into a body whose parts are now in the wrong order.
      ...(open ? { expectedRevision: open.revision } : {}),
    });
  } catch (error: unknown) {
    return storeErrorResult(`PROMPT.md staging buffer for ${taskId}`, error, "write");
  }

  return {
    content: [{
      type: "text" as const,
      text: stage === "start"
        ? `Staged PROMPT.md part 1 for ${taskId} (${assembledBytes} B). Call fn_task_prompt_write with stage "append" for each remaining part, then stage "commit" to publish. Do not repeat a part.`
        : `Staged PROMPT.md for ${taskId} (${assembledBytes} B accumulated). Call fn_task_prompt_write with stage "commit" to publish, or stage "append" with the next part.`,
    }],
    details: {
      staged: true,
      stage,
      stagedBytes: assembledBytes,
      stagingCeilingBytes: PROMPT_STAGING_MAX_BYTES,
    },
  };
}

export function createTaskPromptWriteTool(
  store: TaskStore,
  taskId: string,
  runContext?: RunMutationContext,
  canPersist?: () => boolean,
  /** Called once per refused write so the owning attempt can attribute the failure to the writer, not the planner. */
  onWriteRefused?: (info: { reason: PlanPromptWriteRefusalReason; detail: string }) => void,
): ToolDefinition {
  return {
    name: "fn_task_prompt_write",
    label: "Write PROMPT.md",
    description:
      "Create or replace this task's PROMPT.md with complete plan/spec content. " +
      "Use during fresh triage planning, replanning, or Plan Review repair; provide the complete final PROMPT.md content. " +
      "One section means one generation: the board builds its step list from the headings a submission leaves visible, so the only place a heading may appear a second time is inside the fenced region that quotes the operator's own request. A submission that repeats a section outside that region is refused and nothing is written. " +
      /*
      FNXC:PromptWriteStaging 2026-11-30-07:40 (RUFU-1067):
      The staged channel has to be discoverable from the tool description, because the alternative the
      model otherwise reaches for is the one the operator forbade: repeat the identical oversized call
      (the runtime refuses it again) or shorten the specification to fit (loses approved content). This
      line is the third option, and it names the shape, not a retry.
      */
      "If one call cannot carry the whole document because your own output budget is the limit, do NOT repeat that call and do NOT shorten the specification: send it in parts with stage \"start\", then stage \"append\" per remaining part, then stage \"commit\". The engine assembles the parts and publishes them through this same guarded write.",
    parameters: taskPromptWriteParams,
    execute: async (_id: string, params: Static<typeof taskPromptWriteParams>) => {
      /*
      FNXC:CrossCardWriteAuth 2026-09-23-22:56:
      RUFU-281: PROMPT.md IS the planning surface — writing another card's spec from this session would
      replace a plan its own planner is mid-review on, so this tool refuses a named foreign card instead of
      dropping it silently. The guard runs before the try block and before any planning-lock entry, so a
      refusal leaves zero bytes behind.
      */
      const writeTargetRefusal = guardBoundWriteTarget(taskId, params, "fn_task_prompt_write");
      if (writeTargetRefusal) return writeTargetRefusal;
      /*
      FNXC:PromptWriteStaging 2026-11-30-07:40 (RUFU-1067):
      Everything below this line is the SINGLE publication path, and `stage` only decides where the body
      came from. `start`/`append` accumulate and return before any guard runs (they publish nothing), so
      they cannot half-publish; `commit` reads the assembled body and then behaves exactly like a
      single-call write of those bytes — same step-heading parse, same reset fence, same
      `requireExecutableSteps` / `requireValidPlanPremises` ladder re-run behind the fence, same
      `updateTaskUnlocked` under the planning lifecycle lock, same spec-drift reconcile, same
      `mirrorPlanToProjectDb`, same `getTask` read-back. No guard is skipped for a staged body, because a
      guard skipped for the staged path is a guard the biggest documents never meet.

      The drift check runs BEFORE anything is read from the buffer into the publish path: publishing an
      assembled body over a spec that moved while the parts were arriving would silently retire a newer
      approved plan, which is the exact harm RUFU-534 and RUFU-536 were built to stop.
      */
      let content = params.content;
      let stagedCommit: Awaited<ReturnType<typeof readPromptStagingBuffer>> = null;
      if (params.stage === "start" || params.stage === "append") {
        return stagePromptWriteBody(store, taskId, params.stage, content, runContext);
      }
      if (params.stage === "commit") {
        stagedCommit = await readPromptStagingBuffer(store, taskId);
        if (!stagedCommit) {
          return planPromptWriteRefusalResult(
            taskId,
            "staged-append-without-buffer",
            "no staging buffer is open on this card, so there is nothing to commit",
          );
        }
        let durablePrompt = "";
        try {
          const durableRow = await store.getTask(taskId);
          durablePrompt = (durableRow as { prompt?: string | null } | null)?.prompt ?? "";
        } catch {
          durablePrompt = "";
        }
        if (computeSpecFingerprint(durablePrompt) !== stagedCommit.baseFingerprint) {
          await clearPromptStagingBuffer(store, taskId);
          return planPromptWriteRefusalResult(
            taskId,
            "staged-base-drifted",
            `the durable PROMPT.md no longer matches the bytes stage "start" measured (staged ${stagedCommit.body.length} B)`,
          );
        }
        content = stagedCommit.body;
      }
      if (typeof content !== "string") {
        return planPromptWriteRefusalResult(
          taskId,
          "content-required",
          params.stage
            ? `stage "${params.stage}" needs \`content\` unless it is "commit"`
            : "a single-call PROMPT.md write requires the complete document in `content`",
        );
      }
      /** Buffer teardown for the terminal outcomes of a `commit`; a no-op on every other path. */
      const clearStagedCommitBuffer = async (): Promise<void> => {
        if (stagedCommit) await clearPromptStagingBuffer(store, taskId);
      };
      /*
      FNXC:SpecHeaderOwnership 2026-12-10-23:20 (RUFU-910):
      The store-owned `**Created:**` header is stamped HERE, before the write, so every consumer
      downstream of this point — the shape-refusal ladder, `store.updateTask`/`updateTaskUnlocked`,
      `mirrorPlanToProjectDb`, and the `persisted?.prompt !== content` read-back — reasons about the
      same canonical bytes. Comparing the read-back against the raw submission while the store holds
      a corrected header would kill every corrected write as `prompt-read-back-mismatch`. The row
      read is best-effort: an unreadable row (or an absent/unparseable `createdAt`) leaves the
      submission untouched and un-warned, mirroring the store seam's never-invent rule. A corrected
      value stays a SUCCESS plus a warning (the AgentTextCharset warn-not-refuse precedent): a
      planner that was never given the date must not be able to dead-lock its own card.
      */
      let specHeaderStampNotice: string | null = null;
      try {
        const row = await store.getTask(taskId);
        const stamped = applySpecCreatedHeader(content, row?.createdAt);
        if (stamped !== content) {
          const stampedDate = /^\*\*Created:\*\*\s*(\d{4}-\d{2}-\d{2})$/m.exec(stamped)?.[1] ?? "";
          specHeaderStampNotice = ` The \`**Created:**\` header is store-owned: it was stamped to ${stampedDate} from this card's creation date and is not an authored field. Keep it verbatim in future revisions.`;
          content = stamped;
        }
      } catch {
        // Best-effort: a row read failure must not refuse a valid plan write.
      }
      /*
      FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307):
      This is the ONE guarded surface that SAVES instead of refusing, and the reason is a lifecycle trap,
      not softness about contaminated text. PROMPT.md's `## Original Description` block is copied verbatim
      from the stored card description, and seven cards already carry the incident's Han code points — so a
      refusing guard here would make those cards un-plannable forever: the planner cannot rewrite text the
      plan contract requires it to preserve, the write fails every attempt, and the card dead-locks. A guard
      that breaks the lifecycle is the worse defect (operator requirement 4: rejection must be feedback, not
      a session failure).

      So the contract here is: persist, warn loudly in the tool response naming every code point, and record
      one bounded audit row. The plan author sees exactly which lines to rewrite on the next revision, and
      the event makes the retained text queryable instead of silent. Never the raw characters in the row.
      */
      const promptCharsetFindings = fusionCore.findDisallowedAgentTextChars(content);
      /*
      FNXC:RepositoryScope 2026-08-21-00:58:
      updateTask's authoritative prompt path owns the planning lifecycle lock. Do not wrap this
      tool in that non-reentrant lock: prompt publication would wait on itself before scope
      confirmation could run, so the validated prompt-then-scope compensation remains sequential.
      */
      try {
        // FNXC:StepDependencyValidation 2026-10-01-01:59: Prompt publication must refuse
        // invalid Markdown dependencies before it mutates the authoritative plan.
        // FNXC:PlanPromptWriteRefusal 2026-10-14-10:04 (RUFU-651): that refusal is the writer's
        // verdict on submitted content, so it must not reach the caller as a store outage.
        try {
          fusionCore.parseStepHeadings(content);
        } catch (validationError: unknown) {
          throw new PlanPromptWriteRefusalError(
            "invalid-step-headings",
            validationError instanceof Error ? validationError.message : String(validationError),
          );
        }
        /*
        FNXC:TaskReset 2026-08-22-04:49:
        A triage attempt captured before Reset can outlive the route's non-reentrant planning lock.
        Check its generation immediately before the authoritative write so a stale planner cannot
        recreate PROMPT.md after Reset publishes the description-only state.
        */
        if (canPersist && !canPersist()) {
          throw new PlanPromptWriteRefusalError(
            "planning-reset-fenced",
            `Planning for ${taskId} was reset before PROMPT.md could be persisted`,
          );
        }
        /*
        FNXC:PlanArtifactIntegrity 2026-11-13-02:36 (RUFU-693):
        Refuse a plan that cannot produce a step BEFORE anything is written. The alternative is a card
        that looks planned (approved spec, Plan Review passed) and then dies at `parse`, which is the
        measured RUFU-518 and RUFU-268 failure.

        Ordering is a contract, not a preference, and it ranks by how actionable the answer is:
        1. the planning-reset fence -- a superseded generation must hear "you were reset" first, because
           the alternative advice ("add steps") would have it rewrite a spec whose generation no longer
           exists; the check therefore runs again INSIDE the planning lifecycle lock, beside the fence
           re-check that already lives there;
        2. the store's material-shrink guard -- handled by standing this one down (see
           `submissionRequiresExecutableSteps`), since only the store can measure the durable copy;
        3. this shape refusal.

        FNXC:PlanPremiseGrammar 2026-11-24-02:29 (RUFU-1151) widened the ladder to four ranks with the
        premise-grammar refusal, and it sits LAST for the same reason rank 3 does: the reset fence and the
        material-shrink guard both answer a question the planner can act on immediately ("you were
        superseded", "your argument was truncated — recover the large copy"), while a shape refusal invites
        a rewrite a truncated submission cannot survive. It is declared once and called at both fence points
        exactly like `requireExecutableSteps`, because two copies of a refusal is how the notice and the
        reason drift apart.
        */
        const requireExecutableSteps = async (): Promise<void> => {
          if (await submissionRequiresExecutableSteps(store, taskId, content)) {
            const receivedBytes = Buffer.byteLength(content, "utf8");
            await recordPlanWriteRefusalNotice(store, taskId, {
              action: `Plan write refused: no executable steps (receivedBytes=${receivedBytes}, parsedStepCount=0)`,
              dedupeKey: `plan-prompt-write-refused:${taskId}:missing-implementation-steps:${receivedBytes}`,
            });
            throw new PlanPromptWriteRefusalError(
              "missing-implementation-steps",
              `the submitted plan produced zero executable steps (receivedBytes=${receivedBytes}, parsedStepCount=0)`,
            );
          }
        };
        /*
        FNXC:PlanPremiseGrammar 2026-11-24-02:29 (RUFU-1151):
        The premise refusal throws BEFORE any write, so a refused submission leaves zero bytes behind —
        the property whose absence made RUFU-1100 and RUFU-1148 look like published, ready plans. The
        detail carries the parser's own reason and its own `Plan Premises line N ...` sentence so the
        planner can fix the section without re-deriving why it was refused; the remedy text lives in
        `PLAN_PROMPT_WRITE_REFUSAL_GUIDANCE`.
        */
        const requireValidPlanPremises = async (): Promise<void> => {
          const premiseFinding = await submissionHasUnparseablePlanPremises(store, taskId, content);
          if (!premiseFinding) return;
          await recordPlanWriteRefusalNotice(store, taskId, {
            action: `Plan write refused: unparseable ## Plan Premises (${premiseFinding.reason}): ${premiseFinding.detail}`,
            dedupeKey: `plan-prompt-write-refused:${taskId}:invalid-plan-premises:${premiseFinding.reason}`,
          });
          throw new PlanPromptWriteRefusalError(
            "invalid-plan-premises",
            `the submitted \`## Plan Premises\` section is unparseable (${premiseFinding.reason}): ${premiseFinding.detail}`,
          );
        };
        await requireExecutableSteps();
        await requireValidPlanPremises();
        // Workspace membership is derived from workspace.json at task start; PROMPT.md is plan-only.
        const promptUpdate = { prompt: content };
        if (canPersist) {
          /*
          FNXC:TaskReset 2026-08-22-18:07:
          Reset serializes its publication with the non-reentrant planning lifecycle lock. A
          generation check before `updateTask` is insufficient because that writer can queue behind
          Reset and recreate PROMPT.md after reset commits. Check and write under the same lock,
          using the lock-held TaskStore variants so this tool never re-enters the advisory lock.
          */
          await store.withPlanningLifecycleLock(taskId, async () => {
            if (!canPersist()) {
              throw new PlanPromptWriteRefusalError(
                "planning-reset-fenced",
                `Planning for ${taskId} was reset before PROMPT.md could be persisted`,
              );
            }
            // Re-run the shape refusals behind this fence re-check (see the ordering contract above).
            await requireExecutableSteps();
            await requireValidPlanPremises();
            const updated = await store.withTaskLock(taskId, () => store.updateTaskUnlocked(taskId, promptUpdate, runContext));
            if (store.isBackendMode()) {
              await store.reconcileSpecDriftWhilePlanningLocked(updated).catch((error: unknown) => {
                log.warn(`[spec-lock] deferred drift reconciliation for ${updated.id}: ${error instanceof Error ? error.message : String(error)}`);
              });
            }
            /* FNXC:TaskReset 2026-08-22-18:15: Reset clears agent-authored plan documents under this lifecycle lock. */
            await mirrorPlanToProjectDb(store, taskId, content, {
              author: runContext?.agentId ?? "agent",
            });
          });
        } else {
          await store.updateTask(taskId, promptUpdate, runContext);
        }
        /*
        FNXC:PlanArtifactPersistence 2026-08-22-03:37:
        FN-094 repointed this fail-closed check at updateTask's task-row return value after adding
        workspace-scope publication. The row has no prompt column, so it can never verify PROMPT.md.
        Re-read through getTask after the write because it hydrates the filesystem-backed artifact;
        missing, unreadable, or changed content must still reject publication.
        */
        let persisted: Awaited<ReturnType<TaskStore["getTask"]>>;
        try {
          persisted = await store.getTask(taskId);
        } catch {
          throw new PlanPromptWriteRefusalError(
            "prompt-read-back-mismatch",
            "authoritative PROMPT.md read-back did not match the requested content; persistence could not be verified",
          );
        }
        if (persisted?.prompt !== content) {
          throw new PlanPromptWriteRefusalError(
            "prompt-read-back-mismatch",
            "authoritative PROMPT.md read-back did not match the requested content; persistence could not be verified",
          );
        }
        /*
        FNXC:PlanArtifactPersistence 2026-07-26-03:55:
        `updateTask({ prompt })` writes the project-root PROMPT.md and task.json, but `project.tasks` has
        no `prompt` column — the spec would live only as a file in the project checkout. Reset-fenced
        planners mirror it inside the serialized prompt publication above, preventing Reset from clearing
        the document and then observing a stale mirror recreated after its transaction commits.
        */
        if (!canPersist) {
          await mirrorPlanToProjectDb(store, taskId, content, {
            author: runContext?.agentId ?? "agent",
          });
        }
        /*
        FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): the content is durable, so the warning is appended
        to the SUCCESS text rather than replacing it — the plan did publish, and pretending otherwise would
        make the planner retry a write that already landed. The audit row is bounded (`emitBoundedRunAudit`)
        and awaited after the write, so a dead or hanging audit sink cannot alter the result the caller sees;
        metadata is code points and counts only, never the offending characters or the surrounding prose.

        FNXC:RunAuditEmitShape 2026-11-30-18:31 (RUFU-1025): `run_id` is a NOT NULL column with no writer-side
        default on either lane (`project.run_audit_events` in `@fusion/core`'s schema; the sink writer and
        `recordRunAuditEventWithinTransaction` both pass the field straight through), so an event built without a
        `runId` is a row the database refuses at INSERT and the sink then spills to the dead-letter file, where it
        stays and takes its whole batch of 50 with it. This emitter carried no `runId` for its entire life, so the
        warning it exists to record was never queryable. The seam cannot catch that at compile time: its loose event
        arm accepts an unknown key set, which is why this site and the emit-shape cases in
        `__tests__/agent-tools-agent-text-charset.test.ts` stay locked together - the test is the only check that
        sees a required column missing. The synthetic-run-id fallback beside this field is load-bearing, not
        decorative: the executor's shared-worker registration and the reviewer lane both register this tool with no
        run context, so without it those two producers would answer a `runId`-less event again.
        */
        if (promptCharsetFindings.length > 0) {
          await emitBoundedRunAudit(store, {
            taskId,
            agentId: runContext?.agentId ?? "agent",
            runId: runContext?.runId ?? generateSyntheticRunId("prompt-write-charset", taskId),
            domain: "database",
            mutationType: "task:agent-text-charset-warned",
            target: `task:${taskId}`,
            metadata: {
              source: "fn_task_prompt_write",
              field: "content",
              disallowedCodePointCount: promptCharsetFindings.length,
              disallowedCodePoints: promptCharsetFindings.slice(0, 20).map((f) => f.codePoint),
              persisted: true,
            },
          });
          await clearStagedCommitBuffer();
          return {
            content: [{
              type: "text" as const,
              text: `Updated PROMPT.md for ${taskId}. WARNING: ${fusionCore.formatAgentTextRejection("content", promptCharsetFindings).replace(/^Agent text rejected: /, "Saved with disallowed code points: ")} The plan was published as written; rewrite these code points in your next revision.${specHeaderStampNotice ?? ""}`,
            }],
            details: {
              charsetWarning: true,
              disallowedCodePoints: promptCharsetFindings.map((f) => f.codePoint),
              ...(specHeaderStampNotice ? { specHeaderStampNotice: true } : {}),
            },
          };
        }
        await clearStagedCommitBuffer();
        return {
          content: [{ type: "text" as const, text: `Updated PROMPT.md for ${taskId}.${specHeaderStampNotice ?? ""}` }],
          details: specHeaderStampNotice ? { specHeaderStampNotice: true } : {},
        };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        /*
        FNXC:PromptWriteStaging 2026-11-30-07:40 (RUFU-1067):
        A REFUSAL consumes the buffer; an OUTAGE does not. The distinction is the RUFU-651 rule applied to
        this channel: a refusal will answer the same way forever, so leaving the buffer open invites a
        retry over a base that has since drifted, while a store that was unreachable may well be reachable
        on the next call and `commit` re-checks its staged base fingerprint before publishing anything.
        Forcing a planner to re-emit 60 KB because one INSERT timed out is the failure this card exists to
        remove, so the assembled body survives exactly the case where retrying can succeed.
        */
        if (err instanceof PlanPromptWriteRefusalError) {
          onWriteRefused?.({ reason: err.reason, detail: err.message });
          await clearStagedCommitBuffer();
          /*
          FNXC:PlanArtifactIntegrity 2026-11-13-02:36 (RUFU-693): the stepless-plan refusal carries the
          two counts that make a future instance classifiable without a re-run. Bytes of content the tool
          actually received, plus the parsed step count; never the plan itself.
          */
          return planPromptWriteRefusalResult(
            taskId,
            err.reason,
            err.message,
            err.reason === "missing-implementation-steps"
              ? { receivedBytes: Buffer.byteLength(content, "utf8"), parsedStepCount: 0 }
              : undefined,
          );
        }
        /*
        FNXC:PromptSpecIntegrity 2026-11-11-07:05 (RUFU-536):
        The store's publication gate refuses a document that carries one section twice. Map it to the
        refusal shape — with its `onWriteRefused` attribution, so the owning planning attempt records
        that the writer was refused — rather than letting `storeErrorResult` tell the planner the board
        was unreachable and the call is worth repeating. Nothing was persisted either way; only the
        honesty of the report differs, and RUFU-651 named that difference as the whole point.
        */
        if (isDuplicatedPromptSectionError(err)) {
          onWriteRefused?.({ reason: "duplicated-prompt-section", detail: err.message });
          await clearStagedCommitBuffer();
          return planPromptWriteRefusalResult(taskId, "duplicated-prompt-section", err.message);
        }
        /*
        FNXC:TaskAdmission 2026-11-25-15:20 (RUFU-894):
        The store's publication gate also refuses an unparseable `## Plan Premises` section, so a document
        that reached the row boundary by another route is reported with its real cause. The refusal KIND is
        chosen from the issue the store named, never assumed: only the premise class maps onto the existing
        `invalid-plan-premises` guidance, and any other blocking rule falls through to the generic store
        error rather than borrowing premise advice that cannot fix it.
        */
        if (isPromptDocumentUnpublishableError(err) && err.kind === "plan-premises-unparseable") {
          onWriteRefused?.({ reason: "invalid-plan-premises", detail: err.message });
          await clearStagedCommitBuffer();
          return planPromptWriteRefusalResult(taskId, "invalid-plan-premises", err.message);
        }
        /*
        FNXC:PromptWriteIntegrity 2026-11-11-22:52 (RUFU-534):
        The store refused a material shrink of the accepted spec. Report it in the refusal shape — with
        `onWriteRefused` attribution and a pointer at the largest durable copy — NEVER as a store outage.
        A model that truncated its own tool-call argument sends a truncated string, so a lost spec would
        otherwise re-refuse forever behind an outage message that invites the exact retry that loses content.
        The recovery pointer reads the `plan` document revision chain (feature-detected so a fake store
        degrades to a generic pointer) and names the biggest stored revision, which is the recovery target.
        */
        if (isPromptShrinkRejectedError(err)) {
          let pointer = `the largest copy under this task's "plan" document, if any`;
          if (typeof store.getTaskDocumentRevisions === "function") {
            try {
              const revisions = await store.getTaskDocumentRevisions(taskId, "plan", { limit: 50 });
              let largestRevision: number | null = null;
              let largestBytes = 0;
              for (const rev of revisions ?? []) {
                const bytes = largestPriorPromptBytes([rev.content]);
                if (bytes > largestBytes) {
                  largestBytes = bytes;
                  largestRevision = rev.revision;
                }
              }
              if (largestRevision !== null) pointer = `task document "plan" revision ${largestRevision} (${largestBytes} B)`;
            } catch {
              /* The revisions read is best-effort; the refusal stands with the generic pointer. */
            }
          }
          const detail = `${err.message} Largest durable copy: ${pointer}.`;
          onWriteRefused?.({ reason: "prompt-shrink-rejected", detail });
          await clearStagedCommitBuffer();
          return planPromptWriteRefusalResult(taskId, "prompt-shrink-rejected", detail);
        }
        return storeErrorResult(`PROMPT.md plan mirror for ${taskId}`, err);
      }
    },
  };
}

/*
FNXC:FileScope 2026-07-08-22:40:
Requirement: when an executing agent must edit files beyond the task's declared `## File Scope`, it should extend the declared scope itself rather than silently editing out-of-scope (which strands those edits — the merger's squash is scoped to `## File Scope`, and cross-task overlap blocking + the merge file-scope invariant both read it). This tool appends validated entries to the `## File Scope` section of PROMPT.md and persists via `store.updateTask({ prompt })`, so the same validation (`validateFileScopeInPromptContent`) and task.json/PROMPT.md sync path as `fn_task_prompt_write` applies, and `parseFileScopeFromPrompt` picks the additions up immediately.
Entries are validated with `isValidFileScopeEntry` and de-duplicated against existing scope. Marker-free plain `- \`path\`` lines are used (not the merger's `scopeAutoWiden` HTML-comment marker) so these read as first-class declared scope. Caveat: unlike the merge-time auto-widen, this does NOT re-run the peer-claim refusal (files owned by another active task's scope) — the merge-time invariant remains the backstop for genuine cross-task conflicts.

FNXC:FileScope 2026-11-11-16:09 (RUFU-494):
De-duplication reads the declared scope through core's `extractFileScopeTokens`, the same
leading-candidate harvest the validator and the classifier use. The previous raw `/`([^`]+)`/g` scan
over the section let an inline ANNOTATION answer "Already present" for a path the executor
legitimately needed to add - and a path refused that way cannot be added, so the executor would keep
editing out-of-scope and strand its work at the squash. Same harvest everywhere means the tool, the
validator, and the merge invariant can never disagree about what is declared.
*/
export function createTaskFileScopeAddTool(store: TaskStore, taskId: string, runContext?: RunMutationContext): ToolDefinition {
  return {
    name: "fn_task_file_scope_add",
    label: "Add to File Scope",
    description:
      "Add one or more files/globs to this task's declared ## File Scope when you need to edit beyond the initial scope. " +
      "Use this instead of silently editing out-of-scope files so your changes are not stranded at merge. " +
      "Paths are repo-relative (no leading slash, no `..`).",
    parameters: taskFileScopeAddParams,
    execute: async (_id: string, params: Static<typeof taskFileScopeAddParams>) => {
      /* Every use of this helper refuses or fails the scope write, so all of them are tool errors. */
      const errorContent = (text: string) => ({
        content: [{ type: "text" as const, text }],
        details: {},
        isError: true as const,
      });
      /*
      FNXC:CrossCardWriteAuth 2026-09-23-22:56:
      RUFU-281: File Scope is a merge-boundary write — widening ANOTHER card's scope from this session would
      move that card's merge gate, which the squash-merge scope guard then enforces. Refuse, never redirect.
      */
      const writeTargetRefusal = guardBoundWriteTarget(taskId, params, "fn_task_file_scope_add");
      if (writeTargetRefusal) return writeTargetRefusal;
      try {
        const requested = params.files.map((f) => f.trim()).filter((f) => f.length > 0);
        const rejected = requested.filter((f) => !fusionCore.isValidFileScopeEntry(f));
        const valid = requested.filter((f) => fusionCore.isValidFileScopeEntry(f));

        const task = await store.getTask(taskId);
        const prompt = task.prompt ?? "";
        /*
        FNXC:FileScopeOperatorQuote 2026-12-09-19:55 (RUFU-846):
        This tool used to hand-roll `prompt.match(/^##\s+File Scope\s*$/m)`, so on a spec whose
        operator body quotes a `## File Scope` heading it would append the new entries into the
        QUOTED copy (the operator's verbatim request), silently corrupting the operator's text and
        leaving the real section untouched. It now goes through the shared region-aware locator with
        the card's own operator body as proof input, and the de-dup harvest reads the same locator.
        */
        const located = fusionCore.locateFileScopeSection(prompt, task.description);
        if (!located) {
          return errorContent(
            `ERROR: ${taskId}'s PROMPT.md has no "## File Scope" section to extend. Use fn_task_prompt_write if the spec needs a scope section.`,
          );
        }

        const sectionStart = located.sectionStart;
        const sectionEnd = located.sectionEnd;
        const section = prompt.slice(sectionStart, sectionEnd);

        const existing = new Set(fusionCore.extractFileScopeTokens(prompt, task.description));
        const alreadyPresent = valid.filter((f) => existing.has(f));
        const toAdd = valid.filter((f) => !existing.has(f));

        if (toAdd.length === 0) {
          const parts = ["No files added to File Scope."];
          if (alreadyPresent.length > 0) parts.push(`Already present: ${alreadyPresent.join(", ")}.`);
          if (rejected.length > 0) parts.push(`Rejected (invalid path/glob): ${rejected.join(", ")}.`);
          return errorContent(parts.join(" "));
        }

        const insertion = toAdd.map((f) => `- \`${f}\``).join("\n");
        const sectionTrimmed = section.replace(/\s+$/, "");
        const newSection = sectionTrimmed.length === 0 ? `\n\n${insertion}\n` : `${sectionTrimmed}\n${insertion}\n`;
        const newPrompt = prompt.slice(0, sectionStart) + newSection + prompt.slice(sectionEnd);

        await store.updateTask(taskId, { prompt: newPrompt }, runContext);
        await store
          .appendAgentLog(
            taskId,
            `Added to File Scope: ${toAdd.join(", ")}${params.reason ? ` — ${params.reason}` : ""}`,
            "status",
          )
          .catch(() => {});

        const parts = [`Added to File Scope: ${toAdd.join(", ")}.`];
        if (alreadyPresent.length > 0) parts.push(`Already present: ${alreadyPresent.join(", ")}.`);
        if (rejected.length > 0) parts.push(`Rejected (invalid path/glob): ${rejected.join(", ")}.`);
        return { content: [{ type: "text" as const, text: parts.join(" ") }], details: { added: toAdd } };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        return storeErrorResult(`File Scope update for ${taskId}`, err);
      }
    },
  };
}

/**
 * FNXC:ChatAgentTools 2026-06-18-06:51:
 * Chat sessions do not have an ambient task, but users expect the same `fn_task_document_write` and `fn_task_document_read` names that task-bound lanes expose.
 * Require an explicit `task_id` here, mirroring no-ambient workflow authoring tools, so FN-6635 chat agents can persist task documents without guessing a target task.
 */
export function createChatTaskDocumentTools(store: TaskStore): ToolDefinition[] {
  return [
    {
      name: "fn_task_document_write",
      label: "Write Document",
      description:
        "Save a named document for an explicit task. Read first, then pass expected_revision and/or expected_content_hash for safe CAS publication; stale writes fail and require an explicit rebase. Requires task_id.",
      parameters: chatTaskDocumentWriteParams,
      execute: async (_id: string, params: Static<typeof chatTaskDocumentWriteParams>) => {
        const input: TaskDocumentCreateInput = {
          key: params.key,
          content: params.content,
          author: params.author || "agent",
          ...(params.expected_revision !== undefined ? { expectedRevision: params.expected_revision } : {}),
          ...(params.expected_content_hash !== undefined ? { expectedContentHash: params.expected_content_hash } : {}),
        };

        try {
          const document: TaskDocument = await store.upsertTaskDocument(params.task_id, input);
          return taskDocumentWriteResult(document);
        } catch (error: unknown) {
          return taskDocumentWriteError(error, params.key, params.task_id);
        }
      },
    },
    {
      name: "fn_task_document_read",
      label: "Read Document",
      description:
        "Read a named document for a task, or list all documents when no key is provided. Requires task_id.",
      parameters: chatTaskDocumentReadParams,
      execute: async (_id: string, params: Static<typeof chatTaskDocumentReadParams>) => (
        readTaskDocuments(store, params.task_id, params.key)
      ),
    },
  ];
}

/**
 * FNXC:ArtifactRegistry 2026-06-21-06:50:
 * Agents need to register multi-type artifacts across agents and tasks while using the existing task store registry. A new artifact registration must also announce itself to the dashboard user's inbox, but that notification is best-effort and must never fail the artifact write.
 */
export function createArtifactRegisterTool(
  store: TaskStore,
  authorId: string,
  messageStore?: MessageStore,
  options?: ArtifactRegisterToolOptions,
): ToolDefinition {
  return {
    name: "fn_artifact_register",
    label: "Register Artifact",
    description:
      "Register an artifact (document, image, video, audio, or other) so it appears in the dashboard Artifacts gallery and other agents and tasks can discover it. " +
      "For media you saved to disk (screenshots, wireframes, mockups, screen recordings, PDFs), pass `path` — the file is copied into managed artifact storage. " +
      "HTML mockups (type=document, mimeType=text/html, content or path) render as live sandboxed previews; PDFs (mimeType=application/pdf, path) open in an embedded viewer; videos play with seeking. " +
      "Alternatively provide inline `content` for text/markdown/HTML documents or `dataBase64` image bytes; optionally associate the artifact with a taskId.",
    parameters: artifactRegisterParams,
    execute: async (_id: string, params: Static<typeof artifactRegisterParams>) => registerArtifactForAgent(store, authorId, params, messageStore, options),
  };
}

/**
 * FNXC:ArtifactRegistry 2026-06-21-06:50:
 * Agents need a read-only cross-agent discovery surface for registered multi-type artifacts. Keep list rendering concise so agents can scan ids, media classes, authors, and task context before calling `fn_artifact_view`.
 */
export function createArtifactListTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_artifact_list",
    label: "List Artifacts",
    description:
      "List registered artifacts across agents and tasks. Supports filters for type, authorId, taskId, search, limit, and offset.",
    parameters: artifactListParams,
    execute: async (_id: string, params: Static<typeof artifactListParams>) => listArtifactsForAgent(store, params),
  };
}

/**
 * FNXC:ArtifactRegistry 2026-06-21-06:50:
 * Agents need to inspect artifact metadata plus inline content or URI references without relying on dashboard UI. Render binary media as references so tool output remains lightweight and safe for agent contexts.
 *
 * FNXC:ArtifactRetraction 2026-11-11-12:19 (RUFU-433): a retracted artifact answers with a VOID header and
 * the reason instead of its body. An old link, a pasted id, or a re-read from an agent's own earlier turn
 * all reach this path, and silently returning the tombstoned text there would make the retraction a
 * cosmetic gallery change rather than a real withdrawal of merge-grade input.
 */
export function createArtifactViewTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_artifact_view",
    label: "View Artifact",
    description:
      "View a registered artifact by id, including metadata and inline content when present or the uri/path reference for media artifacts. A retracted artifact returns a VOID header with its reason and no content.",
    parameters: artifactViewParams,
    execute: async (_id: string, params: Static<typeof artifactViewParams>) => viewArtifactForAgent(store, params.id),
  };
}

/*
FNXC:ArtifactRetraction 2026-11-11-12:19 (RUFU-433):
The author-bound retract tool. `authorId` is the CALLING agent's own id, passed by each lane's wiring
exactly as `createArtifactRegisterTool` receives it, because authorship is what the permission is bound to:
the store seam refuses a blank reason and a foreign actor is refused HERE, before any write, so a
mis-claimed retract attempt cannot even rewrite another agent's tombstone attribution. A foreign author
gets a loud refusal naming the real author rather than a silent no-op, because the agent needs to know
whether it is looking at the wrong id or the wrong artifact.
*/
export function createArtifactRetractTool(store: TaskStore, authorId: string): ToolDefinition {
  return {
    name: "fn_artifact_retract",
    label: "Retract Artifact",
    description:
      "Withdraw an artifact you registered earlier when it no longer stands (wrong task or head, superseded by a remediation, duplicated, or containing data it should not carry). " +
      "A mandatory short `reason` is required and is recorded on the artifact and on the card it was attached to. " +
      "The artifact is NOT deleted: it becomes a VOID record that every default read and the gallery hide, so the evidence that a claim was made survives while the claim itself stops presenting as live input. " +
      "Only your own artifacts; retraction moves no card and changes no review verdict; restoring a retracted artifact is operator-only.",
    parameters: artifactRetractParams,
    execute: async (_id: string, params: Static<typeof artifactRetractParams>) => retractArtifactForAgent(store, authorId, params),
  };
}

/**
 * FNXC:ArtifactRegistry 2026-06-21-06:50:
 * Dashboard chat and planning lanes have no ambient task, so artifact tools require an explicit task target for register/list parity while keeping the canonical `fn_artifact_*` tool names available to agents.
 */
export function createChatArtifactTools(store: TaskStore, messageStore?: MessageStore): ToolDefinition[] {
  const chatAuthorId = "dashboard-chat";
  return [
    {
      name: "fn_artifact_register",
      label: "Register Artifact",
      description:
        "Register an artifact for a specific task so it appears in the dashboard Artifacts gallery and other agents can discover it. Requires task_id; accepts a local file `path` (screenshots, wireframes, mockups, recordings, PDFs), inline `content` (text/markdown/HTML — HTML renders as a live preview), or dataBase64 image bytes, and notifies the dashboard inbox best-effort.",
      parameters: chatArtifactRegisterParams,
      execute: async (_id: string, params: Static<typeof chatArtifactRegisterParams>) => registerArtifactForAgent(
        store,
        chatAuthorId,
        {
          type: params.type,
          title: params.title,
          description: params.description,
          mimeType: params.mimeType,
          uri: params.uri,
          content: params.content,
          dataBase64: params.dataBase64,
          path: params.path,
          taskId: params.task_id,
        },
        messageStore,
      ),
    },
    {
      name: "fn_artifact_list",
      label: "List Artifacts",
      description:
        "List registered artifacts for a specific task. Supports filters for type, authorId, search, limit, and offset. Requires task_id. Retracted (VOID) artifacts are hidden unless includeRetracted is set.",
      parameters: chatArtifactListParams,
      execute: async (_id: string, params: Static<typeof chatArtifactListParams>) => listArtifactsForAgent(store, {
        type: params.type,
        authorId: params.authorId,
        taskId: params.task_id,
        search: params.search,
        limit: params.limit,
        offset: params.offset,
        includeRetracted: params.includeRetracted,
      }),
    },
    createArtifactViewTool(store),
    /*
    FNXC:ArtifactRetraction 2026-11-11-12:22 (RUFU-433): the chat/planning lane registers artifacts under
    the fixed `dashboard-chat` author id, so it must hold retract too - a chat-authored mistake would
    otherwise be the one artifact class with no way out. `chatAuthorId` is passed as the bound author, so
    the same authorship rule applies: this lane can withdraw what that lane registered and nothing else.
    */
    createArtifactRetractTool(store, chatAuthorId),
  ];
}

/**
 * FNXC:ArtifactRegistry 2026-07-10-14:30:
 * Executor-lane artifact registration must default to the executing task so agent-produced media
 * lands in the per-task Artifacts tab (and gallery task context) even when the agent omits taskId.
 * `baseDir` anchors relative `path` payloads at the agent's worktree so "screenshots/after.png"
 * resolves where the agent actually saved it.
 *
 * FNXC:CrossCardWriteAuth 2026-09-24-00:45:
 * RUFU-281 disposition: COMPLIANT, unwired. `taskId` is a declared parameter and wins over
 * `options.defaultTaskId`, so a named target was always honoured and the bound-card default only applies
 * when no target is named — the invariant RUFU-281 asks of every write tool. Both branches are pinned in
 * `agent-artifact-tools.test.ts` ("prefers an explicit taskId over the defaultTaskId" and the default-task
 * case) plus the cross-card case in `write-target-conformance.test.ts`.
 *
 * FNXC:CrossCardWriteAuth 2026-11-23-09:01 (RUFU-663):
 * "unwired" no longer holds for a blank target. `??` passes a whitespace string straight through, so the
 * COMPLIANT verdict rested on a value that could not name a card being written to the registry as if it did.
 * The lane now consults the seam's blank predicate at the head of `registerArtifactForAgent`, which covers
 * the agent-bound and chat shapes in one place; the omitted-target and named-target branches are unchanged.
 */
export interface ArtifactRegisterToolOptions {
  baseDir?: string;
  defaultTaskId?: string;
}

async function registerArtifactForAgent(
  store: TaskStore,
  authorId: string,
  params: Static<typeof artifactRegisterParams>,
  messageStore?: MessageStore,
  options?: ArtifactRegisterToolOptions,
) {
  let storeWriteAttempted = false;
  /*
  FNXC:CrossCardWriteAuth 2026-11-23-09:01 (RUFU-663):
  `params.taskId ?? options?.defaultTaskId` survives a whitespace string untouched -- `??` only short-circuits
  on null/undefined -- so a blank target used to reach `store.registerArtifact` and register a row under an id
  no card owns, reported as success. This lane is outside `resolveWriteTarget` because it names its field
  `taskId` and has a third legitimate outcome the seam has no word for: genuinely unassociated (the agent-bound
  lane with no `defaultTaskId`). So the guard asks the seam's own blank predicate of the supplied value and
  answers with the seam's own refusal envelope and code, sitting before the payload reads, before
  `assertReviewArtifactGenerationEligible`, and before `store.registerArtifact` -- zero artifact rows and zero
  inbox notifications on a refusal. The absent-target branch below is untouched: omitting the target still
  means the default card, or a genuinely unassociated artifact.
  */
  const suppliedTargetId: string | undefined = params.taskId;
  if (typeof suppliedTargetId === "string" && isBlankSuppliedTargetId(suppliedTargetId)) {
    return writeTargetErrorResult({
      code: "unsafe-target-id",
      toolName: "fn_artifact_register",
      boundTaskId: options?.defaultTaskId ?? "",
      requestedTaskId: suppliedTargetId,
      message:
        `ERROR: fn_artifact_register refuses its task_id target ${JSON.stringify(suppliedTargetId)}: a supplied card id that is only whitespace cannot name a card. ` +
        `Nothing was registered${options?.defaultTaskId ? `; omit task_id to register on ${options.defaultTaskId}` : "; supply a real task id to associate the artifact with a card"}.`,
    });
  }
  try {
    /*
    FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): artifact title/description/inline content all render
    in the dashboard Artifacts gallery, so they are operator-visible prose. Checked before the payload reads
    and before `registerArtifact`, and this sits inside the function BOTH the task lane and the chat lane
    mount, so one guard covers both tools. Base64 payloads and file paths are binary/bytes and deliberately
    unguarded — the invariant is about agent-authored TEXT, not about file contents.
    */
    for (const [field, value] of [["title", params.title], ["description", params.description], ["content", params.content]] as const) {
      const refusal = agentTextRefusal(field, value);
      if (refusal) return refusal;
    }
    /*
    FNXC:ArtifactRegistry 2026-07-11-09:40:
    docs/agents.md promises "exactly one payload source" for fn_artifact_register. The path and
    dataBase64 readers already reject their own mixed combos with specific messages; this guard
    closes the remaining content+uri gap so both fields are never persisted on one artifact row.
    Zero payload sources stays allowed (metadata-only registrations are unchanged).
    */
    if (params.content !== undefined && params.uri !== undefined) {
      throw new Error("content cannot be combined with uri; provide exactly one artifact payload source: content, uri, dataBase64, or path.");
    }
    const filePayload = await readArtifactFileFromPath(params, options?.baseDir);
    const data = filePayload ? filePayload.data : decodeArtifactDataBase64(params);
    await assertReviewArtifactGenerationEligible(store, {
      type: params.type,
      mimeType: filePayload?.mimeType ?? params.mimeType,
      taskId: params.taskId ?? options?.defaultTaskId,
    });
    const input: ArtifactCreateInput = {
      type: params.type,
      title: params.title,
      description: params.description,
      mimeType: filePayload?.mimeType ?? params.mimeType,
      uri: params.uri,
      content: params.content,
      data,
      authorId,
      authorType: "agent",
      taskId: params.taskId ?? options?.defaultTaskId,
    };

    storeWriteAttempted = true;
    const artifact: Artifact = await store.registerArtifact(input);
    return {
      content: [{
        type: "text" as const,
        text: `Registered artifact "${artifact.title}" (${artifact.type}) with id ${artifact.id}.`,
      }],
      details: { artifactId: artifact.id },
    };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (err: any) {
    /* A payload or eligibility refusal happens before the write, so it is a fact about the request, not an outage. */
    if (!storeWriteAttempted) {
      return {
        content: [{ type: "text" as const, text: `ERROR: ${err?.message ?? err} — artifact not registered` }],
        details: {},
        isError: true,
      };
    }
    return storeWriteFailure(`the artifact "${params.title}"`, err);
  }
}

/**
 * FNXC:ReviewArtifacts 2026-07-17-13:00:
 * Automatic artifact producers share the core eligibility resolver at the
 * registration seam so `user-facing` excludes backend/trivial tasks instead of
 * relying on each future video/live-demo producer to recreate policy. Untargeted
 * artifacts remain registry-wide and are not a task review deliverable.
 */
async function assertReviewArtifactGenerationEligible(
  store: TaskStore,
  artifact: Pick<ArtifactCreateInput, "type" | "mimeType" | "taskId">,
): Promise<void> {
  if (!artifact.taskId || !fusionCore.isReviewArtifact(artifact)) return;
  if (typeof store.getTask !== "function" || typeof store.getSettings !== "function") return;

  const [task, settings] = await Promise.all([store.getTask(artifact.taskId), store.getSettings()]);
  if (!fusionCore.isReviewArtifactGenerationEligible(settings, task.prompt)) {
    throw new Error(`Review artifact generation is disabled for task ${artifact.taskId} by its reviewArtifacts policy.`);
  }
}

/**
 * FNXC:ArtifactRegistry 2026-06-29-00:00:
 * Agents need a portable way to create task-scoped image artifacts without reading arbitrary local files. `dataBase64` decodes inside the tool and then uses TaskStore's existing binary persistence path so registry rows continue to store only managed artifact URIs.
 *
 * FNXC:ArtifactRegistry 2026-06-29-17:05:
 * `dataBase64` is an image-only payload source. Reject empty, non-image, and signature-mismatched bytes early so agents get actionable tool errors instead of persisting artifacts the dashboard cannot preview.
 */
/*
FNXC:ArtifactRegistry 2026-07-10-14:30:
Agents produce screenshots/wireframes/mockups as files on disk (browser tools, design tooling, ffmpeg), and inlining megabytes of base64 into a tool call is impractical — which is why image artifacts were effectively never created. `path` lets the agent register the file it already saved; the bytes are read here and persisted through TaskStore's managed artifact storage so the registry row keeps a servable managed URI even after the worktree is cleaned up.
Image payloads are signature-validated (PNG/JPEG/GIF/WebP binary magic, SVG text sniff) so the dashboard gallery never receives an unpreviewable "image". Non-image media (video/audio/other/document files) only require a resolvable MIME type, inferred from the file extension when omitted.
*/
const ARTIFACT_FILE_MAX_BYTES = 50 * 1024 * 1024;

const ARTIFACT_EXTENSION_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".html": "text/html",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
};

async function readArtifactFileFromPath(
  params: Static<typeof artifactRegisterParams>,
  baseDir?: string,
): Promise<{ data: Buffer; mimeType: string } | undefined> {
  if (params.path === undefined) {
    return undefined;
  }

  const rawPath = params.path.trim();
  if (rawPath.length === 0) {
    throw new Error("path must reference a file on disk.");
  }

  if (params.uri || params.content || params.dataBase64) {
    throw new Error("path cannot be combined with uri, content, or dataBase64; provide exactly one artifact payload source.");
  }

  /*
  FNXC:ArtifactRegistry 2026-07-11-09:45:
  `path` reads server-side files, so it must be contained: an injected tool call must not be able to
  copy arbitrary readable server files (e.g. secrets, /etc files) into managed artifact storage.
  Containment rule (checked BEFORE stat/readFile, on realpath-canonicalized paths so symlinks and
  `../` segments cannot escape; macOS tmpdir /var/folders/... canonicalizes to /private/var/...):
  - Relative paths REQUIRE a configured session `baseDir` (executor/heartbeat worktree) and must
    canonicalize to inside it; without a baseDir they are rejected instead of silently resolving
    against process.cwd() (the server process directory).
  - Absolute paths are allowed only inside the canonical `baseDir` or the canonical OS temp
    directory. The tmpdir allowance is deliberate: browser/screenshot/recording tooling writes
    captures under os.tmpdir(), and agents must be able to register those from every lane.
  - Lanes without a baseDir (dashboard chat, no-baseDir heartbeats) are therefore bounded to
    tmpdir-only absolute paths.
  */
  const isRelative = !isAbsolute(rawPath);
  if (isRelative && !baseDir) {
    throw new Error("relative path requires a workspace directory for this session; pass an absolute path under the OS temp directory instead.");
  }
  const resolvedPath = isRelative ? resolve(baseDir!, rawPath) : rawPath;

  let canonicalPath: string;
  try {
    canonicalPath = await realpath(resolvedPath);
  } catch {
    throw new Error(`path ${resolvedPath} does not exist or is not readable.`);
  }

  let canonicalBaseDir: string | undefined;
  if (baseDir) {
    try {
      canonicalBaseDir = await realpath(baseDir);
    } catch {
      canonicalBaseDir = undefined;
    }
  }
  const canonicalTmpDir = await realpath(tmpdir());
  const isInside = (child: string, root: string): boolean => child === root || child.startsWith(root.endsWith(sep) ? root : root + sep);

  if (isRelative) {
    if (!canonicalBaseDir || !isInside(canonicalPath, canonicalBaseDir)) {
      throw new Error(`path ${rawPath} escapes the session workspace directory ${baseDir}; relative artifact paths must stay inside it.`);
    }
  } else if (!(canonicalBaseDir && isInside(canonicalPath, canonicalBaseDir)) && !isInside(canonicalPath, canonicalTmpDir)) {
    const allowedRoots = [canonicalBaseDir, canonicalTmpDir].filter(Boolean).join(", ");
    throw new Error(`path ${resolvedPath} is outside the allowed roots (${allowedRoots}); artifact files must live under the session workspace directory or the OS temp directory.`);
  }

  let fileStat;
  try {
    fileStat = await stat(canonicalPath);
  } catch {
    throw new Error(`path ${resolvedPath} does not exist or is not readable.`);
  }

  if (!fileStat.isFile()) {
    throw new Error(`path ${resolvedPath} is not a regular file.`);
  }

  if (fileStat.size === 0) {
    throw new Error(`path ${resolvedPath} is empty.`);
  }

  if (fileStat.size > ARTIFACT_FILE_MAX_BYTES) {
    throw new Error(`path ${resolvedPath} is ${fileStat.size} bytes, above the ${ARTIFACT_FILE_MAX_BYTES}-byte artifact limit.`);
  }

  const inferredMime = ARTIFACT_EXTENSION_MIME_TYPES[extname(resolvedPath).toLowerCase()];
  const mimeType = params.mimeType?.toLowerCase().split(";", 1)[0] ?? inferredMime;
  if (!mimeType) {
    throw new Error(`Could not infer a MIME type from ${resolvedPath}; pass mimeType explicitly.`);
  }

  const data = await readFile(canonicalPath);

  if (params.type === "image") {
    if (!mimeType.startsWith("image/")) {
      throw new Error(`image artifacts require an image/* mimeType, got ${mimeType}.`);
    }
    if (!isValidImagePayload(data, mimeType)) {
      throw new Error(`path ${resolvedPath} does not contain valid image bytes matching mimeType ${mimeType}.`);
    }
  }

  /*
  FNXC:ArtifactRegistry 2026-07-11-10:20:
  Video and PDF payloads get the same keep-the-gallery-playable treatment as images: a light
  container-signature check (mp4/mov ftyp box, WebM EBML header, %PDF- prefix) rejects renamed
  junk before it reaches the registry, where the dashboard viewer could not play or render it.
  */
  if (params.type === "video") {
    if (!mimeType.startsWith("video/")) {
      throw new Error(`video artifacts require a video/* mimeType, got ${mimeType}.`);
    }
    if (!hasVideoSignature(data, mimeType)) {
      throw new Error(`path ${resolvedPath} does not contain valid video bytes matching mimeType ${mimeType}.`);
    }
  }

  if (mimeType === "application/pdf" && !data.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    throw new Error(`path ${resolvedPath} does not contain valid PDF bytes (missing %PDF- header).`);
  }

  return { data, mimeType };
}

function hasVideoSignature(data: Buffer, mimeType: string): boolean {
  if (mimeType === "video/webm") {
    // EBML header shared by WebM/Matroska containers.
    return data.subarray(0, 4).equals(Buffer.from("1a45dfa3", "hex"));
  }
  if (mimeType === "video/mp4" || mimeType === "video/quicktime") {
    // ISO BMFF: box size (4 bytes) then "ftyp".
    return data.length >= 8 && data.subarray(4, 8).toString("ascii") === "ftyp";
  }
  // Unknown video containers pass; the mimeType prefix check already ran.
  return true;
}

function isValidImagePayload(data: Buffer, mimeType: string): boolean {
  if (mimeType === "image/svg+xml") {
    const head = data.subarray(0, 4096).toString("utf8").trimStart();
    return head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"));
  }
  return hasImageSignature(data, mimeType);
}

function decodeArtifactDataBase64(params: Static<typeof artifactRegisterParams>): Buffer | undefined {
  if (params.dataBase64 === undefined) {
    return undefined;
  }

  const encoded = params.dataBase64.trim();
  if (encoded.length === 0) {
    throw new Error("dataBase64 must decode to non-empty artifact bytes.");
  }

  if (params.uri || params.content) {
    throw new Error("dataBase64 cannot be combined with uri or content; provide exactly one artifact payload source.");
  }

  if (params.type !== "image") {
    throw new Error("dataBase64 is only supported for image artifacts; use uri or content for other types.");
  }

  const mimeType = params.mimeType?.toLowerCase().split(";", 1)[0];
  if (!mimeType || !mimeType.startsWith("image/")) {
    throw new Error("image artifacts registered with dataBase64 require an image/* mimeType such as image/png.");
  }

  const normalized = encoded.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
    throw new Error("dataBase64 must be valid base64-encoded artifact bytes.");
  }

  const data = Buffer.from(normalized, "base64");

  if (!hasImageSignature(data, mimeType)) {
    throw new Error(`dataBase64 must decode to valid image bytes matching mimeType ${mimeType}.`);
  }

  return data;
}

function hasImageSignature(data: Buffer, mimeType: string): boolean {
  if (mimeType === "image/png") {
    return data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
  }

  if (mimeType === "image/jpeg") {
    return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }

  if (mimeType === "image/gif") {
    const header = data.subarray(0, 6).toString("ascii");
    return header === "GIF87a" || header === "GIF89a";
  }

  if (mimeType === "image/webp") {
    return data.length >= 12
      && data.subarray(0, 4).toString("ascii") === "RIFF"
      && data.subarray(8, 12).toString("ascii") === "WEBP";
  }

  return false;
}

async function listArtifactsForAgent(store: TaskStore, params: Static<typeof artifactListParams>) {
  try {
    const artifacts: ArtifactWithTask[] = await store.listArtifacts({
      type: params.type,
      authorId: params.authorId,
      taskId: params.taskId,
      search: params.search,
      limit: params.limit,
      offset: params.offset,
      includeRetracted: params.includeRetracted,
    });

    if (artifacts.length === 0) {
      return {
        content: [{ type: "text" as const, text: "No artifacts found." }],
        details: {},
      };
    }

    /*
    FNXC:ArtifactRetraction 2026-11-11-12:20 (RUFU-433): a row that only appears under
    `includeRetracted: true` must announce itself as VOID on the same line, with its reason. A bare title
    in the list would let an agent quote a withdrawn claim straight back into a verdict, which is the
    invariant this card exists to hold; the reason is included because "VOID" alone tells an agent nothing
    about whether the claim was wrong or merely superseded.
    */
    const lines = artifacts.map((artifact) => {
      const task = artifact.taskId ? `${artifact.taskId}${artifact.taskTitle ? ` (${artifact.taskTitle})` : ""}` : "no task";
      if (artifact.retractedAt) {
        return `- [VOID] ${artifact.id} [${artifact.type}] ${artifact.title} - retracted by ${artifact.retractedBy ?? "unknown"} at ${artifact.retractedAt}; reason: ${artifact.retractReason ?? "not recorded"}; task: ${task}`;
      }
      return `- ${artifact.id} [${artifact.type}] ${artifact.title} — author: ${artifact.authorId}; task: ${task}`;
    });
    return {
      content: [{
        type: "text" as const,
        text: `Artifacts:\n${lines.join("\n")}`,
      }],
      details: { artifactIds: artifacts.map((artifact) => artifact.id) },
    };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (err: any) {
    return storeErrorResult("the artifact list", err);
  }
}

async function viewArtifactForAgent(store: TaskStore, id: string) {
  try {
    const artifact: Artifact | null = await store.getArtifact(id);
    if (!artifact) {
      return {
        content: [{ type: "text" as const, text: `Artifact "${id}" not found.` }],
        details: {},
      };
    }

    /*
    FNXC:ArtifactRetraction 2026-11-11-12:21 (RUFU-433): the VOID answer returns header lines plus the
    reason and NOTHING else - not `content`, not `uri`, not a media path. Every one of those three is a way
    for a withdrawn claim to be read as live: `content` is the false text itself, `uri` is re-readable by
    any file tool, and a media path is fetchable by a client that never consulted this tool at all. The
    details payload carries `retracted: true` so a structured consumer cannot mistake the answer for a
    successful read of live evidence, and the tombstone stays queryable via `fn_artifact_list` with
    `includeRetracted` - visibility of the withdrawal, invisibility of the claim.
    */
    if (artifact.retractedAt) {
      const voidLines = [
        "VOID - this artifact was retracted and its content is intentionally not returned.",
        `Artifact: ${artifact.title}`,
        `ID: ${artifact.id}`,
        `Original author: ${artifact.authorId} (${artifact.authorType})`,
        `Retracted: ${artifact.retractedAt}`,
        `Retracted by: ${artifact.retractedBy ?? "unknown"}`,
        `Reason: ${artifact.retractReason ?? "not recorded"}`,
      ];
      if (artifact.taskId) voidLines.push(`Task: ${artifact.taskId}`);
      voidLines.push("", "Treat any claim from this artifact as withdrawn. Restoring it is an operator action.");
      return {
        content: [{ type: "text" as const, text: voidLines.join("\n") }],
        details: { artifactId: artifact.id, retracted: true },
      };
    }

    const lines = [
      `Artifact: ${artifact.title}`,
      `ID: ${artifact.id}`,
      `Type: ${artifact.type}`,
      `Author: ${artifact.authorId} (${artifact.authorType})`,
      `Created: ${artifact.createdAt}`,
      `Updated: ${artifact.updatedAt}`,
    ];
    if (artifact.taskId) lines.push(`Task: ${artifact.taskId}`);
    if (artifact.description) lines.push(`Description: ${artifact.description}`);
    if (artifact.mimeType) lines.push(`MIME type: ${artifact.mimeType}`);
    if (typeof artifact.sizeBytes === "number") lines.push(`Size: ${artifact.sizeBytes} bytes`);
    if (artifact.uri) lines.push(`URI: ${artifact.uri}`);
    if (artifact.content) lines.push("", artifact.content);

    return {
      content: [{
        type: "text" as const,
        text: trimSemanticToolRead(lines.join("\n"), "use artifact metadata or a more focused artifact read for more"),
      }],
      details: { artifactId: artifact.id },
    };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (err: any) {
    return storeErrorResult(`the artifact "${id}"`, err);
  }
}

/*
FNXC:ArtifactRetraction 2026-11-11-12:22 (RUFU-433):
The author-bound retract handler, and the reason it is not a thin call into the store. The store seam
(`retractArtifactImpl`) already refuses a blank reason and a foreign retractor, but a refusal that arrives
as a thrown Error reaches the agent as a generic store failure, which is how an agent learns to retry or to
work around the tool. Each refusal is therefore named HERE, before anything is written, with the fact the
agent needs next:
1. A blank/whitespace reason refuses first, naming `reason` as the missing parameter. The reason is the only
   thing a VOID tile can show; an unexplained withdrawal is indistinguishable from the mistake repeating.
2. An unknown id refuses, so "retracted" can never be reported for an artifact that was never registered.
3. A FOREIGN author refuses loudly and names who really authored it, writing zero bytes. Authorship is the
   whole permission: without it any agent could silence another agent's evidence, and overwriting the
   attribution would destroy the provenance a tombstone exists to preserve.
4. An already-VOID artifact answers with the existing tombstone rather than an error, so retrying a
   half-delivered call reports the truth instead of a second failure.

A success answer names the artifact, states that the row was kept rather than deleted, and says whether a
card History line was written - an artifact with no `taskId` has no card to trace, and silently omitting
that line would make the retraction look like it lost its audit trail. Nothing here moves a card, touches a
workflow step result, or clears a pause: a withdrawn claim is not a verdict about the work.
*/
async function retractArtifactForAgent(store: TaskStore, authorId: string, params: Static<typeof artifactRetractParams>) {
  const reason = params.reason?.trim() ?? "";
  if (reason === "") {
    return {
      content: [{
        type: "text" as const,
        text: "Refused: retracting an artifact requires a non-empty `reason` explaining why it no longer stands. Nothing was written.",
      }],
      details: { refused: "reason-required" },
    };
  }

  try {
    const existing: Artifact | null = await store.getArtifact(params.id);
    if (!existing) {
      return {
        content: [{ type: "text" as const, text: `Artifact "${params.id}" not found; nothing was retracted.` }],
        details: { refused: "not-found" },
      };
    }

    if (existing.authorId !== authorId) {
      return {
        content: [{
          type: "text" as const,
          text: `Refused: artifact "${params.id}" was registered by ${existing.authorId}, not by ${authorId}. An agent may retract only its own artifacts, so nothing was written. Ask the author to retract it, or leave it to an operator.`,
        }],
        details: { refused: "not-the-author", artifactId: params.id, authorId: existing.authorId },
      };
    }

    if (existing.retractedAt) {
      return {
        content: [{
          type: "text" as const,
          text: `Artifact "${params.id}" is already VOID (retracted by ${existing.retractedBy ?? "unknown"} at ${existing.retractedAt}; reason: ${existing.retractReason ?? "not recorded"}). Nothing was written again.`,
        }],
        details: { artifactId: params.id, retracted: true, alreadyRetracted: true },
      };
    }

    const artifact = await store.retractArtifact(params.id, { reason, actorId: authorId, actorType: "agent" });
    return {
      content: [{
        type: "text" as const,
        text: [
          `Retracted artifact "${artifact.title}" (${artifact.id}). It is now a VOID record: hidden from every default read and from the gallery, while the row, its file, and its reason are kept.`,
          artifact.taskId
            ? `Card trace: a History line naming the title, you, and the reason was written on ${artifact.taskId}.`
            : "This artifact had no parent card, so there was no History line to write; the audit row still records the withdrawal.",
          "Nothing was deleted, no card moved, and no review verdict changed. Restoring a retracted artifact is an operator action.",
        ].join("\n"),
      }],
      details: { artifactId: artifact.id, retracted: true, taskId: artifact.taskId ?? null },
    };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (err: any) {
    return storeWriteFailure(`retracting the artifact "${params.id}"`, err);
  }
}

async function readTaskDocuments(store: TaskStore, taskId: string, key?: string) {
  try {
    if (key) {
      const document: TaskDocument | null = await store.getTaskDocument(taskId, key);
      if (!document) {
        return {
          content: [{ type: "text" as const, text: `Document "${key}" not found.` }],
          details: {},
        };
      }

      return {
        content: [{
          type: "text" as const,
          text: trimSemanticToolRead(
            `Document: ${document.key}\n` +
              `Revision: ${document.revision}\n` +
              `Updated: ${document.updatedAt}\n\n` +
              document.content,
            "read a narrower document or use its revision metadata before requesting more",
          ),
        }],
        details: {},
      };
    }

    const documents: TaskDocument[] = await store.getTaskDocuments(taskId);
    if (documents.length === 0) {
      return {
        content: [{ type: "text" as const, text: "No documents found for this task." }],
        details: {},
      };
    }

    const lines = documents.map((doc) => `- ${doc.key} (revision ${doc.revision}, updated ${doc.updatedAt})`);
    return {
      content: [{
        type: "text" as const,
        text: `Task documents:\n${lines.join("\n")}`,
      }],
      details: {},
    };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (err: any) {
    return storeErrorResult(`the task documents for task ${taskId}`, err);
  }
}

/**
 * Create a `fn_workflow_list` tool that lists the workflows available for a
 * project (read-only built-ins plus user-authored definitions). Agent-native
 * parity with the dashboard's workflow picker.
 */
export function createWorkflowListTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_workflow_list",
    label: "List Workflows",
    description:
      "List the custom workflows available for this project — read-only built-ins " +
      "(ids starting with 'builtin:') and user-authored definitions. Use before " +
      "fn_workflow_select to discover valid workflow IDs.",
    parameters: workflowListParams,
    execute: async () => {
      try {
        const workflows = await store.listWorkflowDefinitions();
        if (workflows.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No workflows are defined for this project." }],
            details: {},
          };
        }
        const lines = workflows.map(
          (w) => `- ${w.id}: ${w.name}${w.description ? ` — ${w.description}` : ""}`,
        );
        return {
          content: [{ type: "text" as const, text: `Available workflows:\n${lines.join("\n")}` }],
          details: { workflowIds: workflows.map((w) => w.id) },
        };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: `ERROR: Failed to list workflows: ${err?.message ?? err}` }],
          details: {},
          isError: true,
        };
      }
    },
  };
}

/**
 * Create a `fn_workflow_get` tool that returns a single workflow definition by
 * id — id/name/description, whether it is a read-only built-in, and the full
 * resolved IR (nodes/edges/columns/artifacts/fields) as JSON. Agent-native
 * read parity with the dashboard's workflow inspector; the companion read tool
 * to fn_workflow_list. Read-only; an unknown id is reported as a tool error.
 */
export function createWorkflowGetTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_workflow_get",
    label: "Get Workflow",
    description:
      "Fetch a single workflow definition by its ID — its name, description, whether it is a " +
      "read-only built-in, and its full IR (nodes, edges, columns, artifacts, and custom fields) " +
      "as JSON. Use fn_workflow_list to discover IDs first.",
    parameters: workflowGetParams,
    execute: async (_id: string, params: Static<typeof workflowGetParams>) => {
      const workflowId = params.workflow_id?.trim();
      if (!workflowId) {
        return {
          content: [{ type: "text" as const, text: "ERROR: workflow_id is required." }],
          details: {},
          isError: true,
        };
      }
      try {
        const def = await store.getWorkflowDefinition(workflowId);
        if (!def) {
          return {
            content: [{ type: "text" as const, text: `ERROR: Unknown workflow id '${workflowId}'. Use fn_workflow_list to discover valid IDs.` }],
            details: {},
            isError: true,
          };
        }
        const builtin = isBuiltinWorkflowId(def.id);
        const payload = {
          id: def.id,
          name: def.name,
          description: def.description,
          builtin,
          ir: def.ir,
          // Preserve editor node positions so a read→modify→write cycle does not
          // strip the layout. May be absent for older/built-in defs; only include
          // when present to keep the payload tidy.
          ...(def.layout ? { layout: def.layout } : {}),
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
          details: { workflowId: def.id, builtin, ...(def.layout ? { layout: def.layout } : {}) },
        };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: `ERROR: Failed to get workflow: ${err?.message ?? err}` }],
          details: {},
          isError: true,
        };
      }
    },
  };
}

/**
 * Create a `fn_workflow_select` tool that assigns a workflow definition to a
 * task (defaulting to the current task). Mirrors the dashboard's per-task
 * workflow selection so an agent can set up a task the same way a user can.
 */
export function createWorkflowSelectTool(store: TaskStore, currentTaskId: string): ToolDefinition {
  return {
    name: "fn_workflow_select",
    label: "Select Workflow",
    description:
      "Assign a custom workflow to a task by its workflow ID. Defaults to the " +
      "current task when task_id is omitted. Note: selecting a workflow does not " +
      "retroactively change a pipeline already running — it applies when the task " +
      "next executes its steps. Use fn_workflow_list to find valid IDs.",
    parameters: workflowSelectParams,
    execute: async (_id: string, params: Static<typeof workflowSelectParams>) => {
      /*
      FNXC:CrossCardWriteAuth 2026-09-24-00:45: RUFU-281 disposition COMPLIANT — the declared `task_id` wins
      and the session card is only the omitted-target default, so the guard is "the write names the target".
      Pinned both ways by write-target-conformance.test.ts.

      FNXC:CrossCardWriteAuth 2026-11-23-09:01 (RUFU-663):
      That COMPLIANT verdict was reached through `params.task_id?.trim() || currentTaskId`, which also silently
      re-homed a whitespace target onto the session's own card -- a durable `task_workflow_selection` write to
      a card nobody named, reported as success. The invariant is not the seam's alone: a supplied blank target
      is a refusal in every lane a card write is reachable from. The decision therefore moves onto the shared
      resolver, keeping the same disposition (`honours`) and the same byte-identical outcomes for a named id
      and for an omitted one -- both still pinned by the conformance sweep's two branches.
      */
      const target = resolveWriteTarget(currentTaskId, params, { toolName: "fn_workflow_select", disposition: "honours" });
      if (!target.ok) return writeTargetErrorResult(target.refusal);
      const taskId = target.taskId;
      try {
        const { enabledWorkflowSteps: enabled, reconciliation } =
          await store.selectTaskWorkflowAndReconcile(taskId, params.workflow_id);
        const stepSummary = `${enabled.length} step${enabled.length === 1 ? "" : "s"} enabled`;
        // Surface the reconciliation outcome so the agent observes any re-home:
        // a preserved card stays put; an unpreserved card moves fromColumn→toColumn.
        const rehomeNote =
          reconciliation && !reconciliation.preserved && reconciliation.fromColumn !== reconciliation.toColumn
            ? ` Re-homed from '${reconciliation.fromColumn}' to '${reconciliation.toColumn}'.`
            : reconciliation
              ? ` Card preserved in '${reconciliation.toColumn}'.`
              : "";
        return {
          content: [{
            type: "text" as const,
            text: `Selected workflow ${params.workflow_id} for ${taskId} (${stepSummary}).${rehomeNote}`,
          }],
          details: { taskId, workflowId: params.workflow_id, enabledWorkflowSteps: enabled, reconciliation },
        };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        /*
        FNXC:WorkflowColumns 2026-07-28-00:00 (U12 — PR #2512 review):
        TRANSLATE the switch re-home failure so the agent gets an actionable, retryable
        result instead of an opaque message. `selectionCommitted` is the field that
        matters: false means nothing was written and the task is intact (destination
        column full, caught before any commit) so the agent can make room and retry;
        true means the selection committed and the re-home then lost a race, so the
        task is INCONSISTENT and the agent must not treat the switch as done.
        */
        if (err?.name === "WorkflowSwitchRehomeFailedError") {
          return {
            content: [{ type: "text" as const, text: `ERROR: ${err.message}` }],
            details: {
              code: "workflow-switch-rehome-failed",
              taskId: err.taskId,
              workflowId: err.workflowId,
              fromColumn: err.fromColumn,
              intendedColumn: err.intendedColumn,
              selectionCommitted: err.committed === true,
              ...(err.reason !== undefined ? { reason: err.reason } : {}),
            },
            isError: true,
          };
        }
        return storeErrorResult("workflow selection", err);
      }
    },
  };
}

/**
 * Create a `fn_task_promote` tool that manually releases a held task out of its
 * hold column — the agent-native equivalent of the dashboard's "promote" action.
 * Defaults to the current task. Wraps {@link promoteHeldTask}.
 *
 * FNXC:WorkflowScheduling 2026-08-29-00:24:
 * FN-245 removes the agent-native plan-gate override. The tool exposes only a
 * normal promote request and reports an unplanned refusal plainly, so agents
 * cannot waive pending planning or plan review.
 */
export function createTaskPromoteTool(store: TaskStore, currentTaskId: string): ToolDefinition {
  return {
    name: "fn_task_promote",
    label: "Promote Held Task",
    description:
      "Manually promote a held task out of its hold column, releasing it regardless of the " +
      "hold's release kind (the explicit operator action a 'manual' hold waits for). Defaults " +
      "to the current task. Returns the destination column, or a rejection reason when the task " +
      "is not held, is still waiting on planning or plan review, or the destination is full.",
    parameters: taskPromoteParams,
    execute: async (_id: string, params: Static<typeof taskPromoteParams>) => {
      /*
      FNXC:CrossCardWriteAuth 2026-09-24-00:45: RUFU-281 disposition COMPLIANT — declared `task_id` wins over
      the session-card default; the default (release THIS card) stays intact. Both branches pinned by
      write-target-conformance.test.ts.

      FNXC:CrossCardWriteAuth 2026-11-23-09:01 (RUFU-663):
      Same trim-collapse, same defect, and the costliest kind of silent miss: promoting releases a held card
      into execution. A `task_id` of only whitespace now refuses through the shared resolver before
      `promoteHeldTask` is reached, so no card is released on a target the tool could not read. The omitted
      default (release THIS card) and an explicit foreign id both keep their exact prior outcome.
      */
      const target = resolveWriteTarget(currentTaskId, params, { toolName: "fn_task_promote", disposition: "honours" });
      if (!target.ok) return writeTargetErrorResult(target.refusal);
      const taskId = target.taskId;
      try {
        const outcome = await promoteHeldTask(store, taskId);
        if (outcome.released) {
          return {
            content: [{
              type: "text" as const,
              text: `Promoted ${taskId} to column '${outcome.toColumn}'.`,
            }],
            details: {
              taskId,
              released: true,
              toColumn: outcome.toColumn,
            },
          };
        }
        /*
        FNXC:ExecutionAdmissionReason 2026-10-18-10:01 (RUFU-718):
        This refusal used to print one sentence for six different conditions — `plan-review-pending`,
        a human approval the operator still owes, a live planner, a replan request, a duplicate
        redirect, and an unplanned seed all read as "still waiting on planning or plan review", which
        told an agent nothing it could act on. `promoteHeldTask` now carries the closed reason plus a
        sentence naming that cause and its next action, so the sentence is printed as-is and `reason`
        travels beside it. `rejection` on the wire is unchanged, and no waiver exists: an unplanned
        card is still refused (FN-245).
        */
        const reasonSentence = outcome.detail?.trim();
        const message = outcome.rejection === "unplanned-for-execution"
          ? (reasonSentence || `${taskId} is still waiting on planning or plan review.`)
          : outcome.rejection ?? "unknown";
        return {
          content: [{
            type: "text" as const,
            text: `ERROR: Could not promote ${taskId}: ${message}${message.endsWith(".") ? "" : "."}`,
          }],
          details: { taskId, released: false, rejection: outcome.rejection, ...(outcome.reason ? { reason: outcome.reason } : {}) },
          isError: true,
        };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        return storeErrorResult("task promotion", err);
      }
    },
  };
}

/*
FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
What each writer/service refusal MEANS, rendered for the caller. The vocabulary is the closed set
from the core service (the five writer refusals plus `foreign-card`); a new reason must be added
here too or the renderer falls through to the bare reason code.
*/
const QUEUE_BOOST_REFUSAL_MEANING: Record<QueueBoostRefusalReason, string> = {
  "foreign-card": "this session is bound to its own card, and a rank change is a real side effect on every sibling in the queue - a foreign card's rank requires the card's own session or an unbound coordination principal",
  "not-found": "no such card exists",
  "deleted": "the card was deleted",
  "active": "the card is actively executing - a claimed card is never re-ranked",
  "scope-changed": "the card's queue scope (column or workflow) moved under this call, so the boost was refused rather than applied to a stale lane",
  "no-queue": "the card's lane has no dispatch queue to boost in",
};

/*
FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
Render one half of the dispatch-rank answer. Every unavailable shape reads as "not measured", never
as a guessed position or a zero (the RUFU-372 honest-absence rule the standing resolver encodes).
*/
function renderQueueRankFacts(rank: QueueStandingRankResult): string {
  if (!rank.measured) return `dispatch rank not measured (${rank.reason})`;
  if (!rank.located) return `dispatch rank not measured - the card is not inside the scanned dispatch window (scanned ${rank.scannedCount} of ${rank.total} queued cards)`;
  return `dispatch position ${rank.position} of ${rank.total} (${rank.aheadCount} card(s) ahead, ${rank.behindCount} behind)`;
}

/*
FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
Render one structured service result as the readable agent answer. Refusals carry the closed reason
code plus its meaning; grants carry the post-write rank and the in-force verdict from the single
`resolveEffectiveQueueBoost` decision (reader, admission and this answer cannot disagree).

Exported (RUFU-1089 Step 4) so the pi extension renders the SAME answer as the engine lanes.
*/
export function renderQueueBoostResult(result: QueueBoostAttemptResult): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError?: boolean } {
  if (!result.ok) {
    const meaning = QUEUE_BOOST_REFUSAL_MEANING[result.reason] ?? result.reason;
    return {
      content: [{ type: "text", text: `ERROR: fn_task_boost refused to boost ${result.taskId} (${result.reason}): ${meaning}. Nothing was written.` }],
      details: { taskId: result.taskId, refused: result.reason },
      isError: true,
    };
  }
  const effective = resolveEffectiveQueueBoost(result.task, { workflowId: result.boost.workflowId });
  const outcomeNote = result.outcome === "idempotent"
    ? "The same rank record already existed (idempotent replay); no new sequence was minted."
    : result.outcome === "repaired-encoding"
      ? "The stored rank was one encoding layer too deep and was rewritten in place; the rank, sequence and stay are unchanged."
      : "";
  const lines = [
    `Boosted ${result.taskId} in its dispatch queue (outcome: ${result.outcome}).`,
    outcomeNote,
    renderQueueRankFacts(result.rank) + " (order basis: dispatch).",
    effective
      ? "The boost is in force for this card's current stay."
      : "The boost was recorded but no longer matches this card's current stay, so it is inert.",
    "A rank is not permission to start: dispatch order changes, but admission still decides when work actually runs.",
  ];
  return {
    content: [{ type: "text", text: lines.filter((line) => line.length > 0).join("\n") }],
    details: {
      taskId: result.taskId,
      outcome: result.outcome,
      ...(result.rank.measured && result.rank.located && result.rank.aheadCount !== null && result.rank.behindCount !== null
        ? { cardsAhead: result.rank.aheadCount, cardsBehind: result.rank.behindCount }
        : {}),
    },
  };
}

/*
FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
The agent-surface boost lever. Target SHAPE validation is the shared write-target seam's job; the
cross-card AUTHORIZATION decision belongs to the shared core service's principal rule, so every
agent-surface attempt - granted or refused - reaches the service and leaves exactly one audit row
(the RUFU-1089 acceptance contract). The seam disposition is therefore `honours`: it validates the
supplied id (blank/unsafe/conflict refusals stay free) and adopts it, and the service then refuses a
bound principal naming a foreign card with `foreign-card` and zero rank writes. A bound instance and
an unbound instance differ ONLY in the principal they pass; there is no second authorization path.

The description carries the CEO decision of 2026-12-07 as two test-assertable clauses: NAME the slot
holder, and REMOVE THE GATE that holds the slot - never bypass the queue order.
*/
export function createTaskBoostTool(store: TaskStore, boundTaskId: string): ToolDefinition {
  return {
    name: "fn_task_boost",
    label: "Boost Task Queue Rank",
    description:
      "Raise one card's dispatch rank in its queue lane so it is considered sooner. A rank is NOT permission to start: dispatch order changes, but admission still decides when work actually runs. " +
      "If the lane slot is held, call fn_task_queue_standing, NAME the slot holder, and REMOVE THE GATE that holds the slot (release the stale holder through its owning recovery lane or escalate to the operator) - never bypass the queue order and never pause the predecessors. " +
      "A bound session may boost only its own card; an unbound coordination session may boost any eligible card. Boosting one card demotes every sibling behind it, so use it deliberately.",
    parameters: taskBoostParams,
    execute: async (_toolCallId: string, params: unknown) => {
      const target = resolveWriteTarget(boundTaskId, params, { toolName: "fn_task_boost", disposition: "honours" });
      if (!target.ok) return writeTargetErrorResult(target.refusal);
      if (!target.taskId) {
        return {
          content: [{ type: "text", text: "ERROR: fn_task_boost has no bound task and no task_id was supplied - an unbound session must name the card to boost. Nothing was written." }],
          details: { writeTarget: "refused", refusalCode: "no-bound-card", toolName: "fn_task_boost" },
          isError: true,
        };
      }
      try {
        const result = await applyQueueBoostAsAgent(store, {
          taskId: target.taskId,
          /*
          FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
          A fresh idempotency key per call: each invocation is a new boost intent and must mint a
          new rank sequence. A genuinely retried transport call carries the SAME key itself and
          replays idempotently - that is the writer's contract, not something this tool mints.
          */
          requestId: `agent-boost-${target.taskId}-${randomUUID()}`,
          principal: { kind: "agent", ...(boundTaskId ? { boundTaskId } : {}) },
        });
        return renderQueueBoostResult(result);
      } catch (err: unknown) {
        return storeErrorResult("task boost", err);
      }
    },
  };
}

/*
FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
Render the full standing answer (boost state, dispatch rank, lane capacity with slot holders, stall
reason) with honest absence on every unavailable half. This is the read side of the boost lever:
it answers "who holds the slot" so the remedy names the holder and removes the gate, never bypasses
the queue order.

Exported (RUFU-1089 Step 4) so the pi extension registers the SAME readable answer as the engine
lanes: one renderer, three surfaces, no second phrasing to drift.
*/
export function renderQueueStanding(standing: TaskQueueStanding): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown>; isError?: boolean } {
  if (!standing.found) {
    return {
      content: [{ type: "text", text: `No card ${standing.taskId} exists - no queue standing could be measured for it.` }],
      details: { taskId: standing.taskId, found: false },
      isError: true,
    };
  }
  const lines: string[] = [`Queue standing for ${standing.taskId} (column: ${standing.column ?? "unknown"}).`];

  if (!standing.boost || !standing.boost.present) {
    lines.push("Boost: no queue rank is recorded for this card.");
  } else if (standing.boost.effective) {
    lines.push(`Boost: a rank IS in force for the current stay (sequence ${standing.boost.sequence ?? "unknown"}).`);
  } else {
    lines.push(`Boost: a rank is recorded but INERT for the current stay (no longer matches the card's ${standing.boost.inertReason === "none" ? "stay" : standing.boost.inertReason}); it will not affect dispatch unless the card returns to that stay.`);
  }

  if (!standing.rank || !standing.rank.measured) {
    lines.push(`Dispatch rank: not measured (${standing.rank && !standing.rank.measured ? standing.rank.reason : "unavailable"}).`);
  } else if (!standing.rank.located) {
    lines.push(`Dispatch rank: not measured - the card is not inside the scanned dispatch window (scanned ${standing.rank.scannedCount} of ${standing.rank.total} queued cards).`);
  } else {
    lines.push(`Dispatch rank: position ${standing.rank.position} of ${standing.rank.total} (${standing.rank.aheadCount} card(s) ahead, ${standing.rank.behindCount} behind); order basis: dispatch.`);
  }

  if (!standing.lane || !standing.lane.measured) {
    lines.push(`Lane capacity: not measured (${standing.lane && !standing.lane.measured ? standing.lane.reason : "unavailable"}).`);
  } else {
    const capacity = standing.lane.capacity;
    if (!capacity.hasTrait) {
      lines.push(`Lane capacity: the lane carries no capacity trait; slots are not limited here.`);
    } else if (capacity.limit === null) {
      lines.push(`Lane capacity: no finite limit on this lane's budget (${capacity.occupantCount === null ? "occupant count not measured" : `${capacity.occupantCount} occupant(s)`}).`);
    } else {
      lines.push(`Lane capacity: ${capacity.occupantCount === null ? "occupant count not measured" : `${capacity.occupantCount} occupant(s)`} of ${capacity.limit} (${capacity.remaining === null ? "remaining not measured" : `${capacity.remaining} slot(s) remaining`}) across ${standing.lane.budgetColumns.join(", ")}.`);
    }
    if (standing.lane.slotHolders.length === 0) {
      lines.push("Slot holders: none recorded for this lane.");
    } else {
      const holders = standing.lane.slotHolders
        .map((holder) => `${holder.taskId} (${holder.status ?? "status unknown"}${holder.ageMs !== null ? `, in lane ${Math.round(holder.ageMs / 60000)}m` : ""}${holder.stallCode ? `, stalled: ${holder.stallCode}` : ""})`)
        .join(", ");
      lines.push(`Slot holders (oldest first): ${holders}.`);
    }
  }

  lines.push(standing.stall
    ? `Stall reason: ${standing.stall.code} - ${standing.stall.reason}`
    : "Stall reason: none recorded on this card.");
  lines.push("A rank is not permission to start: if the lane slot is held, name the slot holder and remove the gate that holds the slot - never bypass the queue order.");

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details: {
      taskId: standing.taskId,
      ...(standing.boost ? { boostPresent: standing.boost.present, boostEffective: standing.boost.effective } : {}),
      ...(standing.rank && standing.rank.measured && standing.rank.located && standing.rank.aheadCount !== null && standing.rank.behindCount !== null
        ? { cardsAhead: standing.rank.aheadCount, cardsBehind: standing.rank.behindCount }
        : {}),
      ...(standing.lane && standing.lane.measured ? { slotHolderCount: standing.lane.slotHolders.length } : {}),
    },
  };
}

/*
FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
The standing read tool. Read-only by construction: it resolves through the core standing resolver
and calls no store writer. The target is validated with the read side's one-segment rule before it
reaches the store, and every unavailable half of the answer reports itself as unmeasured.
*/
export function createTaskQueueStandingTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_task_queue_standing",
    label: "Read Task Queue Standing",
    description:
      "Read one card's queue standing: whether a boost is present and in force, its dispatch rank (position, cards ahead/behind), the lane's capacity and who holds the slots, and the card's stall reason. " +
      "Read-only, and a rank is not permission to start: if the lane slot is held, name the slot holder and remove the gate that holds the slot - never bypass the queue order.",
    parameters: taskQueueStandingParams,
    execute: async (_toolCallId: string, params: unknown) => {
      const raw = (params as Record<string, unknown> | null)?.task_id;
      if (typeof raw !== "string" || raw.trim().length === 0) {
        return {
          content: [{ type: "text", text: "ERROR: fn_task_queue_standing requires a task_id naming the card whose standing to read. Nothing was written." }],
          details: { readTarget: "refused", toolName: "fn_task_queue_standing" },
          isError: true,
        };
      }
      const taskId = raw.trim();
      try {
        // Same one-segment rule the read side uses (RUFU-204): refuse ids that cannot name a card
        // before the id can reach a store lookup.
        fusionCore.assertAgentLogTaskId(taskId);
      } catch (error) {
        return {
          content: [{ type: "text", text: `ERROR: fn_task_queue_standing refused target id ${JSON.stringify(taskId)}: ${error instanceof Error ? error.message : String(error)}.` }],
          details: { readTarget: "refused", toolName: "fn_task_queue_standing" },
          isError: true,
        };
      }
      try {
        const standing = await resolveTaskQueueStanding(store, taskId);
        return renderQueueStanding(standing);
      } catch (err: unknown) {
        return storeErrorResult("task queue standing", err);
      }
    },
  };
}

/*
FNXC:ChatTaskMutationTools 2026-07-26-12:00:
Chat permission-parity (#2376) adds these lifecycle tools so permanent-agent chat can archive/delete/retry/etc under the same task_agent_mutation gate as heartbeat/executor.
Keep catch blocks typed as unknown (no-explicit-any); their failure text formats through the shared store-result composer, which owns the Error-or-string decision these catches used to repeat.
*/

export function createTaskArchiveTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_task_archive",
    label: "Archive Task",
    description:
      "Archive a task from any live column (move to archived). " +
      "Archived tasks are preserved for historical reference but moved out of the main board view. " +
      "If the task is still referenced as a lineage parent by another task, archiving is rejected unless removeLineageReferences:true is passed.",
    parameters: taskArchiveParams,
    execute: async (_id: string, params: Static<typeof taskArchiveParams>) => {
      try {
        const task = await store.archiveTask(params.id, {
          removeLineageReferences: params.removeLineageReferences === true,
        });
        return {
          content: [{ type: "text" as const, text: `Archived ${task.id} → ${task.column}` }],
          details: { taskId: task.id, column: task.column },
        };
      } catch (err: unknown) {
        return storeErrorResult("task archive", err);
      }
    },
  };
}

export function createTaskUnarchiveTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_task_unarchive",
    label: "Unarchive Task",
    description:
      "Unarchive an archived task (move from archived → its restore column). " +
      "Restores to the pre-archive column when available, with active execution columns downgraded to todo.",
    parameters: taskUnarchiveParams,
    execute: async (_id: string, params: Static<typeof taskUnarchiveParams>) => {
      try {
        const task = await store.unarchiveTask(params.id);
        return {
          content: [{ type: "text" as const, text: `Unarchived ${task.id} → ${task.column}` }],
          details: { taskId: task.id, column: task.column },
        };
      } catch (err: unknown) {
        return storeErrorResult("task unarchive", err);
      }
    },
  };
}

export interface TaskDeleteToolOptions {
  /**
   * FNXC:TaskDeleteCallerSlot 2026-12-12-07:00 (RUFU-951):
   * The session's OWN bound task id, and the only sanctioned writer of the caller slot. Supplied by
   * the chat host from `actionGateContext.taskId`; never derived from the delete argument. Absent for
   * an unbound session, which stays honest absence (`callerTaskId: null`). */
  callerTaskId?: string;
}

export function createTaskDeleteTool(store: TaskStore, options: TaskDeleteToolOptions = {}): ToolDefinition {
  return {
    name: "fn_task_delete",
    label: "Delete Task",
    description:
      "Soft-delete a task from active Fusion board views. " +
      "The task row and artifacts are preserved; optional allowResurrection marks the ID for intentional recreation. " +
      "If the task is still referenced as a lineage parent by another task, deletion is rejected unless removeLineageReferences:true is passed.",
    parameters: taskDeleteParams,
    execute: async (_id: string, params: Static<typeof taskDeleteParams>) => {
      try {
        const task = await store.deleteTask(params.id, {
          allowResurrection: params.allowResurrection === true,
          removeLineageReferences: params.removeLineageReferences === true,
          /*
          FNXC:TaskDeleteAttribution 2026-11-14-01:42 (RUFU-236):
          `TaskDeleteAuditContext.taskId` is the CALLER's task, never the target, and it doubles as the
          self-delete guard input (`auditContext.taskId === id` throws TaskSelfDeleteError in both
          `deleteTaskImpl` and its PostgreSQL mirror). This lane used to stamp `params.id` — the target —
          into it, so the guard matched on every call and no chat agent could delete ANY task (observed
          live twice while closing duplicate card RUFU-235). A chat session carries no ambient task, so the
          key is omitted entirely: `taskId: undefined` would satisfy the guard yet keep an own key, and the
          attribution contract is "absent caller is recorded as absent" (`callerTaskId: null`).
          `callerKind: "agent-tool"` is required rather than inferable: an absent kind persists as
          `api-unattributed`, which tells the operator "nothing claimed responsibility" instead of the true
          `agent-tool` sentence in `task-delete-notice.ts`. This mirrors the pi-extension agent-tool lane in
          `packages/cli/src/extension.ts`, which forwards a caller task id only when its context really has one.
          The guard itself is correct and untouched — pinned by
          `packages/core/src/__tests__/postgres/store-self-delete-guard.pg.test.ts`.

          FNXC:TaskDeleteCallerSlot 2026-12-12-07:00 (RUFU-951):
          RUFU-236 made the caller slot absent; this makes it structurally one-writer. The slot has
          exactly one sanctioned writer — the session's own bound task, forwarded through
          `options.callerTaskId` (the chat host fills it from `actionGateContext.taskId`) — so the
          delete argument can never populate it and the store's self-delete guard is reachable from
          the chat lane instead of permanently satisfied by absence. The key is spread conditionally on
          a truthy caller: an equal id is forwarded and the STORE refuses (comparing here and dropping
          it would be the laundering this invariant exists to remove), and absence stays absence — no
          own `taskId: undefined` key.
          */
          auditContext: {
            agentId: "chat",
            runId: `chat-delete-${params.id}-${Date.now()}`,
            callerKind: "agent-tool",
            ...(options.callerTaskId ? { taskId: options.callerTaskId } : {}),
          },
        });
        return { content: [{ type: "text" as const, text: `Deleted ${task.id}` }], details: { taskId: task.id } };
      } catch (err: unknown) {
        return storeErrorResult("task deletion", err);
      }
    },
  };
}

export interface TaskRetryToolOptions {
  /** Legacy probe retained so pre-fence hosts fail closed rather than resetting a live handoff. */
  isMergePending?: (taskId: string) => boolean | Promise<boolean>;
  /**
   * FNXC:MergeRetryAdmission 2026-09-20-03:25:
   * ProjectEngine owns the reset because its queue can claim outside TaskStore's lock.
   */
  resetInReviewMergeRetry?: (task: Task) => Promise<"reset" | "pending" | "changed" | "unavailable">;
  /** ProjectEngine-owned re-review fence for failed pre-merge results with no verdict. */
  rerouteFailedNoVerdictPreMergeReview?: (task: Task) => Promise<"rerouted" | "pending" | "changed" | "unavailable" | "not-applicable">;
}

export function createTaskRetryTool(store: TaskStore, options: TaskRetryToolOptions = {}): ToolDefinition {
  return {
    name: "fn_task_retry",
    label: "Retry Task",
    description:
      "Retry a failed task. Clears failure state and re-queues the task for execution. Also reaches a card stranded by a dead workflow gate — a required Plan/Code Review row that failed with no verdict while the card sits in a pre-execution lane with an approved plan — and discharges that gate in place, without moving the card or discarding its plan, steps or worktree. It further reaches a card whose PLANNING run itself exhausted (a spec timeout parked as `queued` or `needs-replan` in its own planning lane, which no status gate used to accept) and re-arms it to needs-replan in place, leaving the card's lane, specification, steps and worktree untouched.",
    parameters: taskRetryParams,
    execute: async (_id: string, params: Static<typeof taskRetryParams>) => {
      try {
        const task = await store.getTask(params.id);
        /*
        FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
        Refused at entry, before any counter reset or work: if an agent-reachable Retry could clear a
        terminal-until-human park, the disposition would mean nothing — the loop this card removes is
        precisely "an agent keeps pushing a card that only a human may retire". The same refusal must
        hold on the CLI and dashboard surfaces; the operator door is Retry on the Blocked panel, which
        clears the fence wholly through `resumeExternallyBlockedTask`.
        */
        if (fusionCore.isOperatorClosureDisposition(task)) {
          const message = `Task ${params.id} is parked as Blocked for operator closure (${fusionCore.OPERATOR_CLOSE_REQUIRED}) and cannot be retried from an agent tool. ${fusionCore.OPERATOR_CLOSURE_CLEAR_ACTION}`;
          return {
            content: [{ type: "text" as const, text: message }],
            details: { taskId: params.id, refused: "operator-closure", currentStatus: task.status },
            isError: true,
          };
        }
        const retryIr = await fusionCore.resolveWorkflowIrForTask(store, params.id).catch(() => undefined);
        const resolvedReviewColumns = retryIr === undefined ? [] : fusionCore.resolveReviewColumns(retryIr);
        const retryReviewColumns = new Set(resolvedReviewColumns.length > 0 ? resolvedReviewColumns : ["in-review"]);
        const isInReviewStatusNone =
          retryReviewColumns.has(task.column) && (task.status === null || task.status === undefined);
        /*
        FNXC:MergeRetryAdmission 2026-09-20-02:52:
        Completed status-none review cards are also the normal manual-review hold shape.
        Only effective auto-merge permits chat to treat that shape as a lost merge handoff.
        */
        const effectiveAutoMergeDisabled = fusionCore.resolveEffectiveAutoMerge(task, await store.getSettings()) === false;
        const completedSteps = task.steps.length > 0
          && task.steps.every((step) => step.status === "done" || step.status === "skipped");
        const isInReviewMergeRetryStall = !effectiveAutoMergeDisabled && isInReviewStatusNone
          && ((task.mergeRetries ?? 0) > 0 || completedSteps);

        /*
        FNXC:MergeRetryAdmission 2026-09-20-02:40:
        Chat retry must share the review/status-none recovery contract with the CLI,
        extension, and dashboard. A completed card whose merge handoff vanished stays
        in review: moving it to the execution rebound would re-run approved work.
        */
        if (isInReviewMergeRetryStall) {
          /*
          FNXC:MergeRetryAdmissionRefusal 2026-12-16-03:00 (RUFU-1102):
          Every refusal on this seam answers through core's closed `MergeRetryAdmissionRefusalCode` set:
          one sentence per cause, one deduplicated History line, and one bounded run-audit row, so the
          card and the audit store both remember a refusal the operator only reached by clicking. The two
          genuine merge-protection refusals and the review-state race keep their exact pre-RUFU-1102
          wording; the missing-callback arm answers `reset-provider-unwired` — a named host-wiring class
          with an actionable alternative — instead of the old false merge-authority verdict that measured
          only this tool's own wiring. No refusal calls updateTask, updateTaskAtomic, or
          moveTask: a refusal is narration plus telemetry, never a lifecycle move.
          */
          const refuseMergeRetryAdmission = async (
            code: fusionCore.MergeRetryAdmissionRefusalCode,
          ) => {
            await fusionCore.recordMergeRetryAdmissionRefusal(store, params.id, code, "chat-tool");
            void emitBoundedRunAudit(store, {
              taskId: params.id,
              agentId: "agent-tools",
              runId: generateSyntheticRunId("merge-retry-refusal", params.id),
              domain: "database",
              mutationType: "task:merge-retry-admission-refused",
              target: `task:${params.id}`,
              metadata: {
                taskId: params.id,
                reasonCode: code,
                source: "chat-tool",
                column: task.column,
                resetProviderWired: Boolean(options.resetInReviewMergeRetry),
                noVerdictProviderWired: Boolean(options.rerouteFailedNoVerdictPreMergeReview),
              },
            });
            return {
              content: [{ type: "text" as const, text: fusionCore.mergeRetryAdmissionRefusalSentence(code, params.id) }],
              details: { taskId: params.id, currentStatus: task.status },
              isError: true,
            };
          };
          const noVerdictOutcome = options.rerouteFailedNoVerdictPreMergeReview
            ? await options.rerouteFailedNoVerdictPreMergeReview(task)
            : "not-applicable";
          if (noVerdictOutcome === "rerouted") {
            await store.logEntry(params.id, "Retry requested via chat tool (failed no-verdict review re-seeded)");
            return {
              content: [{ type: "text" as const, text: `Retried ${params.id} in review (failed review re-seeded)` }],
              details: { taskId: params.id, newColumn: task.column },
            };
          }
          if (noVerdictOutcome === "pending") {
            return await refuseMergeRetryAdmission("no-verdict-fence-pending");
          }
          if (noVerdictOutcome === "unavailable") {
            return await refuseMergeRetryAdmission("no-verdict-fence-unavailable");
          }
          if (noVerdictOutcome === "changed") {
            return await refuseMergeRetryAdmission("no-verdict-fence-changed");
          }
          /*
          FNXC:MergeRetryAdmission 2026-09-20-02:52:
          A null status is written after queue admission, before the merger persists its transient
          status. Consult ProjectEngine's queue ownership rather than resetting that live handoff.
          An unreadable owner probe refuses recovery because retrying could clobber an active merge.

          FNXC:MergeRetryAdmissionRefusal 2026-12-16-03:00 (RUFU-1102):
          The missing-callback arm is a host-wiring condition, not a measurement of merge state: it says
          only that the host assembling this tool did not pass the ProjectEngine-owned reset. It answers
          `reset-provider-unwired` — naming the class and the dashboard surface where ProjectEngine owns
          the queue — and never borrows the authority of a merge verdict. The removed sentence and the
          literal that pinned it are recorded in `merge-retry-admission-refusal.test.ts` (core) and in
          the RUFU-1102 card; this file must not carry the literal back (the engine audit test scans for
          it).
          */
          if (!options.resetInReviewMergeRetry) {
            return await refuseMergeRetryAdmission("reset-provider-unwired");
          }
          const resetOutcome = await options.resetInReviewMergeRetry(task);
          if (resetOutcome === "pending") {
            return await refuseMergeRetryAdmission("merge-queue-pending");
          }
          if (resetOutcome === "unavailable") {
            return await refuseMergeRetryAdmission("owner-probe-unavailable");
          }
          if (resetOutcome !== "reset") {
            return await refuseMergeRetryAdmission("review-state-changed");
          }
          /*
          FNXC:NoVerdictReviewRecovery 2026-09-23-20:36:
          Only ProjectEngine may re-seed a failed no-verdict gate because it owns the
          merge queue. A TaskStore-level fallback here could run after that fence releases
          and create a review continuation alongside a newly admitted merge.
          */
          await store.logEntry(params.id, "Retry requested via chat tool (in-review merge retry, mergeRetries reset)");
          return {
            content: [{ type: "text" as const, text: `Retried ${params.id} in review (merge retry state cleared)` }],
            details: { taskId: params.id, newColumn: task.column },
          };
        }

        /*
        FNXC:StrandedGateRetry 2026-10-13-03:55 (STAS-299 req 4):
        The card self-heal stranded by flipping a dead Plan Review row to `failed` while it sat in its
        hold lane with an approved plan is the shape that had NO agent-reachable hatch at all: its
        failure lives in a step row, not in a card status, so the status gate below refused it and
        STAS-281 stalled 2.2 days. Core answers the shape identically here, on the CLI, in the
        extension tool and on the board, so no surface can call the same card un-retryable.

        Nothing moves and nothing is discarded: only the verdict-less gate rows are dropped, which is
        what lets the gate re-run against the plan that was already approved.
        */
        const strandedGateRetry = fusionCore.classifyStrandedGateRetry({ task, ir: retryIr });
        if (strandedGateRetry.kind === "stranded-gate") {
          const gateStepIds = strandedGateRetry.gateStepIds;
          const unrunGateIds = strandedGateRetry.unrunGateIds ?? [];
          /*
          FNXC:UnrunGateRetryAdmission 2026-12-08-06:00: this surface writes through plain
          `store.updateTask`, so the RUFU-562 pause-lift rule applies here as it does in the
          planning-stranded arm below: the operator surfaces get the lift from the
          `buildManualRetryResetPatchIfCurrent` wrapper inside `applyRetryReset`, and a plain-write
          surface must state it or the lift happens nowhere. Only the zero-row shape spreads it —
          that is the shape whose park vocabulary (`merge-gate-reroute-budget-exhausted`) names Retry
          as its door, and the spread is `{}` for every non-paused or operator-held card.
          */
          await store.updateTask(params.id, unrunGateIds.length > 0
            ? { ...fusionCore.buildStrandedGateRetryPatch(task, gateStepIds), ...fusionCore.buildAutoPauseClearPatch(task) }
            : fusionCore.buildStrandedGateRetryPatch(task, gateStepIds));
          const shapeSentence = gateStepIds.length > 0
            ? `verdict-less ${gateStepIds.join(", ")} gate row(s) discharged in ${task.column}; approved plan, step list and worktree preserved`
            : `required gate(s) ${unrunGateIds.join(", ")} never ran (zero result rows) in ${task.column}; merge-gate re-seed episode re-armed; card did not move`;
          await store.logEntry(params.id, `Retry requested via chat tool (${shapeSentence})`);
          return {
            content: [{
              type: "text" as const,
              text: gateStepIds.length > 0
                ? `Retried ${params.id} in ${task.column}: the verdict-less ${gateStepIds.join(", ")} gate row(s) were discharged, so the gate re-runs against the approved plan. The card did not move and its steps, plan and worktree are intact.`
                : `Retried ${params.id} in ${task.column}: the required gate(s) ${unrunGateIds.join(", ")} never produced a result row, so the merge-gate re-seed episode was re-armed and the gate will run against this card. The card did not move and its steps, plan and worktree are intact.`,
            }],
            details: { taskId: params.id, column: task.column, strandedGateRetried: true, gateStepIds, unrunGateIds },
          };
        }
        /*
        FNXC:PlanningStrandedRetry 2026-11-10-15:40 (RUFU-575, chat-tool surface of four):
        Core's single classification, the same call the CLI command, the extension tool and the board route
        make. Placed BEFORE the status gate rather than inside its refusal arm, and that placement is the
        parity: a legacy `PLANNING_FAILED_EXHAUSTED:` park IS `failed`, so a check nested in the refusal arm
        would let the `failed`/`stuck-killed` half of this population fall through to the generic path
        below - which clears the status to `null` and MOVES the card - while the CLI command re-armed the
        identical row to `needs-replan` without moving it. One card, one answer, on all four surfaces.

        The shape SANE-282 was found in (`queued`, or SANE-524's `needs-replan`) never reached a hatch at
        all: the status gate refused both with "is not in a retryable state" while the spec run's terminal
        error sat on the row.

        FNXC:DeadPlanContinuationRetry 2026-12-03-12:18 (RUFU-1255, the feed this line now passes):
        The third evidence family sits on `workflow_work_items`, so this call passes the card's own task
        continuations, read through the same core reader the other three surfaces use. This surface is the
        one a chat-driven agent reaches, and the reported card (RUFU-1253) was refused here exactly as it
        was refused by the CLI: a dead `plan` row with a status-NULL task row was invisible to a
        task-row-only classification.
        */
        const planningStrandedRetry = fusionCore.classifyPlanningStrandedRetry({
          task,
          ir: retryIr,
          planContinuations: await fusionCore.readTaskPlanningContinuations(store, params.id),
        });
        if (planningStrandedRetry.kind === "planning-stranded") {
          await store.updateTask(params.id, {
            /*
            FNXC:RetryPauseLiftParity 2026-12-02-16:39 (RUFU-562 class, agent surface):
            The counter reset alone is not a release. RUFU-562's finding was that a Retry which zeroes
            the budget while `paused`+`pausedReason` stand leaves the card permanently inadmissible
            (`couldBeCandidate` refuses a paused card outright) while the tool reports success. The three
            operator surfaces get the lift from `buildManualRetryResetPatchIfCurrent`, which spreads
            `buildAutoPauseClearPatch(live)` into every patch it accepts; this surface writes through
            plain `store.updateTask`, so the lift must be stated here or it happens nowhere.
            */
            ...fusionCore.buildAutoPauseClearPatch(task),
            ...fusionCore.buildManualRetryResetPatch({ resetMergeRetries: true, reopenGateReseedEpisode: true }),
            ...fusionCore.buildPlanningStrandedRetryPatch(task),
          });
          await store.logEntry(
            params.id,
            `Retry requested via chat tool (${fusionCore.describePlanningStrandedRetryAdmission(planningStrandedRetry.via, task.column)}; re-armed to needs-replan - the card did not move and its specification, steps, worktree and branch are untouched)`,
          );
          return {
            content: [{
              type: "text" as const,
              text: `Retried ${params.id} in ${task.column}: the exhausted planning run was re-armed to needs-replan, so the planner runs the specification again. The card did not move and its specification, steps, worktree and branch are intact.`,
            }],
            details: { taskId: params.id, column: task.column, planningStrandedRetried: true },
          };
        }
        if (task.status !== "failed" && task.status !== "stuck-killed") {
          return { content: [{ type: "text" as const, text: `Task ${params.id} is not in a retryable state (status: ${task.status || "none"})` }], details: { taskId: params.id, currentStatus: task.status }, isError: true };
        }
        /*
        FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4, RUFU-472 / RUFU-284 / RUFU-304):
        Placed after the two non-destructive hatches and immediately before this tool's own destructive write -
        which is the worst of the four Retry surfaces for this class, because the generic path clears the status
        AND moves the card, so the reopen hook at the move seam wipes `workflowStepResults` whole and the
        approved gate's APPROVE row goes with it. The same core classifier answers here, on the CLI, in the
        extension tool and on the board, so one card gets one answer; the refusal names the operator waiver,
        the only action this card can still take.
        */
        const approvalDestroyingRetry = fusionCore.findApprovalDestroyingRetry({ task, ir: retryIr });
        if (approvalDestroyingRetry) {
          // FNXC:ApprovalDestroyingRetry 2026-11-14-02:10 (RUFU-599 Step 7): one durable History line per refused
          // Retry, written through the shared core seam. Without it the card reports no trace of an attempt an
          // agent just made, and the next reader - operator or agent - presses the same destructive button.
          await fusionCore.recordApprovalDestroyingRetryRefusal(store, params.id, approvalDestroyingRetry, "chat-tool");
          return {
            content: [{ type: "text" as const, text: `Task ${params.id}: ${approvalDestroyingRetry.sentence}` }],
            details: {
              taskId: params.id,
              retryRefusal: "approval-destroying",
              waiverStepId: approvalDestroyingRetry.waiver.workflowStepId,
              destroyedApprovalStepId: approvalDestroyingRetry.destroyedApproval.workflowStepId,
            },
            isError: true,
          };
        }
        /*
        FNXC:ReviewEvidenceRetry 2026-12-12-18:20 (RUFU-979, measured on RUFU-379 at 2026-11-12T08:33:53Z):
        THE REQUIRED FALLBACK CLASSIFICATION. The `not-approval-destroying` answer used to fall straight
        through to the generic tail below - a review-to-hold crossing whose reopen hook wipes
        `workflowStepResults` whole. Measured: the reported shape (both pre-merge gates APPROVE,
        `status: "failed"`, `pausedReason: "in-review-stall-deadlock"`, no waiver offered because no gate is
        refusing) came back with 0 gate rows, 11 `pending` steps and `column = todo`, with no refusal and no
        History line. This surface HAS an `isInReviewMergeRetryStall` branch, but its admission requires a
        status-NULL review card, which is exactly why the reported `status: "failed"` shape skipped it - so
        the guard sits HERE, after the status gate and after the waiver classifier, before the moving tail.
        Placement is the contract: the waiver classifier is asked FIRST, so a card that could answer both
        keeps the RUFU-599 sentence.
        */
        const reviewEvidenceRetry = fusionCore.classifyReviewEvidenceRetry({ task, ir: retryIr });
        if (reviewEvidenceRetry.kind === "review-evidence-in-place") {
          const preservedIds = reviewEvidenceRetry.preservedApprovals.map((approval) => approval.workflowStepId);
          /*
          Same non-destructive plain-`store.updateTask` seam this tool's stranded-gate branch uses: clear the
          failure state IN PLACE (no `moveTask`, no `resolveReboundTargetForTask`), lift the engine-authored
          park through `buildAutoPauseClearPatch` ({} for an operator hold - and a card whose park is not
          liftable never reaches this arm), and reset the retry counters so the next merge pass buys a fresh
          budget. `workflowStepResults`, steps, `branch` and `worktree` are not in the patch, so they cannot
          be touched.
          */
          await store.updateTask(params.id, {
            status: null,
            error: null,
            ...fusionCore.buildAutoPauseClearPatch(task),
            ...fusionCore.buildManualRetryResetPatch({ resetMergeRetries: true, reopenGateReseedEpisode: true }),
          });
          await store.logEntry(
            params.id,
            `Retry requested via chat tool (review-evidence preserved: ${preservedIds.join(", ")} gate approval(s) kept; card stayed in ${task.column}; no move, no gate rows discarded, steps and worktree intact)`,
          );
          return {
            content: [{
              type: "text" as const,
              text: `Retried ${params.id} in ${task.column}: the ${preservedIds.join(", ")} approving gate row(s) were kept, the failure state and retry counters were cleared, and the card did not move. Its steps, branch and worktree are intact.`,
            }],
            details: {
              taskId: params.id,
              column: task.column,
              reviewEvidencePreserved: true,
              preservedApprovalStepIds: preservedIds,
            },
          };
        }
        if (reviewEvidenceRetry.kind === "review-evidence-held") {
          // FNXC:ReviewEvidenceRetry 2026-12-12-18:20: the ONLY write on refusal is the bounded, deduped
          // narration History line; zero lifecycle mutation rides with it.
          await fusionCore.recordReviewEvidenceRetryRefusal(store, params.id, reviewEvidenceRetry.refusal, "chat-tool");
          return {
            content: [{ type: "text" as const, text: `Task ${params.id}: ${reviewEvidenceRetry.refusal.sentence}` }],
            details: {
              taskId: params.id,
              retryRefusal: fusionCore.REVIEW_EVIDENCE_RETRY_PARK_HELD_CODE,
              refusalCode: fusionCore.REVIEW_EVIDENCE_RETRY_PARK_HELD_CODE,
              preservedApprovalStepIds: reviewEvidenceRetry.refusal.preservedApprovals.map((approval) => approval.workflowStepId),
              remedies: ["fresh-code-review", "fn_task_bypass_review"],
            },
            isError: true,
          };
        }
        /*
        FNXC:RetryPauseLiftParity 2026-12-02-16:39 (RUFU-562 + RUFU-395 + RUFU-261, agent surface):
        Measured live 2026-12-02 on `RUFU-1195`: this generic branch wrote only `{status:null,error:null}`
        and moved the card, and the row afterwards still read `paused=1`,
        `paused_reason=stuck-loop-exhausted-manual-intervention-required`, `stuck_kill_count=6`. The Retry
        reported success, triage still refused the card (`couldBeCandidate` refuses a paused card outright),
        AND the card was no longer retryable at all — the status gate here admits only
        `failed`/`stuck-killed`, so this write consumed the only state that made it reachable and left it
        one notch deeper than it found it. Two rules were unimplemented here:

        - **RUFU-562**: an engine-authored exhaustion park (`stuck-loop-exhausted`,
           `branch-conflict-recovery-exhausted`, `in-review-stall-deadlock`,
           `merge-gate-reroute-budget-exhausted`) is in `buildAutoPauseClearPatch`'s allow-list precisely
           because its own remedy sentence names Retry as its door. The operator surfaces get that lift
           from the `buildManualRetryResetPatchIfCurrent` wrapper; this branch has no wrapper, so without
           the explicit spread the door is named and never walked through.
        - **RUFU-395**: "a park that reads a number Retry cannot reset has no door". With no counter
           reset the stuck-kill budget stayed spent, so the released card would re-park on its very next
           kill rather than consuming the declared budget again.

        `userPaused` is safe by that same allow-list's own ordering: `buildAutoPauseClearPatch` checks
        `userPaused === true` FIRST and returns `{}` for an operator hold, so a hand-parked card is not
        released here — the 52-card operator-park population stays exactly where the operator left it.
        `parkOnHold: false` states RUFU-261's release intent so no move-shaped write can re-park the card
        this call was asked to run.
        */
        await store.updateTask(params.id, {
          status: null,
          error: null,
          ...fusionCore.buildAutoPauseClearPatch(task),
          ...fusionCore.buildManualRetryResetPatch({ resetMergeRetries: true, reopenGateReseedEpisode: true }),
        });
        /*
        FNXC:TaskRetry 2026-07-31-23:59 (review finding on #3152 — the move resolved, the REPORT did not):
        The rebound target is resolved once and reused for the move, the log line, the response text
        and `details.newColumn`. Converting only the `moveTask` argument left three places still
        naming `"todo"`, so on a renamed board the card correctly landed in (say) `backlog` while the
        operator and the task log were both told it went to `todo` — a lie that is worse than the
        original literal, because the original at least agreed with itself.

        `details.newColumn` is the one that travels: it is machine-readable output other tooling can
        act on, so a wrong value there is not merely cosmetic.
        */
        const retryTarget = await fusionCore.resolveReboundTargetForTask(store, params.id);
        // FNXC:RetryPauseLiftParity 2026-12-02-16:39: `parkOnHold: false` is the release statement every
        // Retry surface carries (RUFU-261); without it this move is a plain move and the hold-lane park
        // predicate is free to fire on any caller that resolves a user source.
        /*
        FNXC:LifecycleContainment 2026-12-19-16:25 (RUFU-1131):
        This Retry is agent-INITIATED intent, not automatic recovery: the chat tool was called by an
        agent on a card the agent chose to retry, which this codebase classifies with the honest
        `"user"` stamp (RUFU-406: an agent's CLI move keeps the "user" stamp). Declaring it keeps the
        move legal under the tightened move authority — an undeclared automatic WIP -> hold rebound is
        now refused at the store — and matches the operator Retry surfaces, which declare the same
        source. The tool's own guards (approval-destroying refusal, review-evidence classification)
        run before this tail and keep their authority unchanged.
        */
        /*
        FNXC:CliRetryWriteOrder 2026-12-20-08:40 (RUFU-1213, chat-tool surface):
        Canonical order — refusal checks -> retry reset -> moveTask -> logEntry. This surface writes
        the reset through plain `store.updateTask` (the RUFU-562 pause-lift parity is stated inline
        above), which is safe under this order precisely because the reset runs FIRST: an unfenced
        write cannot throw a supersession, and the move's reopen hooks clear branch/worktree only
        after the reset has committed. A move failure after the committed reset narrates the partial
        application through the shared refusal-notice seam instead of failing silently.
        */
        try {
          await store.moveTask(params.id, retryTarget, { parkOnHold: false, moveSource: "user" });
        } catch (moveFailure) {
          const reason = moveFailure instanceof Error ? moveFailure.message : String(moveFailure);
          await fusionCore.recordRetryRefusalNotice(store, params.id, {
            sentence:
              `the move to ${retryTarget} was refused (${reason}) after the retry reset had already landed — ` +
              `the failure state, pause and retry counters are cleared and the card remains in ${task.column}; ` +
              `run the retry again to complete it`,
            dedupeKey: `retry-partial-application:${params.id}:${retryTarget}`,
          }, "chat-tool");
          throw new Error(
            `Retry partially applied for ${params.id}: the retry reset landed but the move to ${retryTarget} failed (${reason}). ` +
            `The card remains in ${task.column}; run the retry again to complete it.`,
          );
        }
        await store.logEntry(params.id, "Retry requested via chat tool", `Task reset to ${retryTarget} for retry`);
        return { content: [{ type: "text" as const, text: `Retried ${params.id} → ${retryTarget}` }], details: { taskId: params.id, newColumn: retryTarget } };
      } catch (err: unknown) {
        return storeErrorResult("task retry", err);
      }
    },
  };
}

/*
FNXC:CrossCardWriteAuth 2026-09-24-00:45:
RUFU-281 carve-out: pause/unpause are TARGET-FORCED, not session-bound. Their schemas declare a required `id`
and they carry no session card, so there is no ambient default a supplied target could be silently ignored
against — the card named in `id` IS the card written, which is the invariant the seam protects. Routing them
through `resolveWriteTarget` would only add a second name for one target.
*/
export function createTaskPauseTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_task_pause",
    label: "Pause Task",
    description: "Pause an active task so the executor will not pick it up on the next heartbeat.",
    parameters: taskPauseParams,
    execute: async (_id: string, params: Static<typeof taskPauseParams>) => {
      try {
        const task = await store.pauseTask(params.id, true);
        return { content: [{ type: "text" as const, text: `Paused ${task.id}` }], details: { taskId: task.id, column: task.column } };
      } catch (err: unknown) {
        return storeErrorResult("task pause", err);
      }
    },
  };
}

export function createTaskUnpauseTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_task_unpause",
    label: "Unpause Task",
    description: "Resume a previously paused task so the executor can pick it up again. A card parked as Blocked for operator closure (OPERATOR_CLOSE_REQUIRED) is refused here - only the operator's Retry on the Blocked panel clears that park.",
    parameters: taskUnpauseParams,
    execute: async (_id: string, params: Static<typeof taskUnpauseParams>) => {
      try {
        /*
        FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
        The store refuses the lift itself (see `pauseTaskImpl`), so this check exists to report the
        truth instead of a false `Unpaused X`: an agent that hears "unpaused" about a card that is
        still frozen will conclude the disposition is broken and escalate, while the operator who must
        act is never told. The remedy is named before the store is called.
        */
        const current = await store.getTask(params.id);
        /*
        FNXC:OperatorClosurePark 2026-11-23-12:55 (RUFU-648):
        A missing row is answered here rather than left to `isOperatorClosureDisposition`'s property read, which
        would throw a TypeError that the catch below composes as "did not reach the task store / The board
        recorded nothing. Retry the call". That sentence is a false claim about a card that simply does not
        exist: it sends the agent to retry a read that will never succeed and hides the real condition. The
        tool-write-failure drive (`tool-write-failure-boundary-drive.test.ts`, no-such-row stance) is what
        measured this, and it is the stance a real missing id takes.
        */
        if (!current) {
          return { content: [{ type: "text" as const, text: `Task ${params.id} not found.` }], details: { error: "not-found" }, isError: true };
        }
        if (fusionCore.isOperatorClosureDisposition(current)) {
          const message = `Task ${params.id} is parked as Blocked for operator closure (${fusionCore.OPERATOR_CLOSE_REQUIRED}) and stays parked. ${fusionCore.OPERATOR_CLOSURE_CLEAR_ACTION}`;
          return { content: [{ type: "text" as const, text: message }], details: { taskId: params.id, refused: "operator-closure" } };
        }
        const task = await store.pauseTask(params.id, false);
        return { content: [{ type: "text" as const, text: `Unpaused ${task.id}` }], details: { taskId: task.id, column: task.column } };
      } catch (err: unknown) {
        return storeErrorResult("task unpause", err);
      }
    },
  };
}

/*
FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
The durable-agent honest exit for "this card's work already landed (or was withdrawn) and only a
human may retire it". Measured 2026-10-12: eight cards in exactly that state had no lever, so the
fleet re-dispatched them forever — 63 to 2,038 agent-log rows each, RUFU-481's log attributed to
three different lanes (engineer 321 / executor 304 / triage 92) — while ~326 todo cards waited behind
the same running-agent cap those loops were holding.

Why not `fn_task_pause`: pause is reserved for explicit operator manual control, so an agent writing
it would violate the Move-Task contract, and `pauseTask(id, false)` is one call away from erasing it.
Why not a title prefix: prose is never admission evidence. This tool therefore writes the FN-209
external-block fence through the ONE core factory, never `store.pauseTask`, and never `userPaused`.

TARGET-FORCED like pause/unpause (see the carve-out above): the schema declares a required `id` and
carries no session card, so the card named in `id` IS the card written.
*/
export function createTaskParkForOperatorTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_task_park_for_operator",
    label: "Park For Operator Closure",
    description:
      "Declare that THIS card's work is already delivered or withdrawn and that only a human may close it. " +
      "The card freezes as Blocked with code OPERATOR_CLOSE_REQUIRED: it stops being planned, dispatched, re-dispatched, " +
      "or swept, it releases its shared capacity slot, and the operator sees a Blocked badge plus a History line naming the action that clears it. " +
      "This is NOT a completion claim and NOT a pause - Retry on the Blocked panel re-admits the card. " +
      "Do not use it for missing tooling, failing tests, or work you could still do; those stay in your session.",
    parameters: taskParkForOperatorParams,
    execute: async (_id: string, params: Static<typeof taskParkForOperatorParams>) => {
      try {
        const reason = params.reason?.trim();
        if (!reason) {
          const message = "fn_task_park_for_operator requires a non-empty `reason` naming what already landed or was withdrawn.";
          return { content: [{ type: "text" as const, text: message }], details: { error: message }, isError: true };
        }
        const task = await store.getTask(params.id);
        /*
        FNXC:OperatorClosurePark 2026-11-23-12:55 (RUFU-648):
        Same missing-row honesty as `fn_task_unpause` above: without this guard the fence check throws on
        `null.externalBlock` and the catch reports a store outage for what is really an unknown id.
        */
        if (!task) {
          const message = `Task ${params.id} not found - nothing was parked.`;
          return { content: [{ type: "text" as const, text: message }], details: { error: "not-found" }, isError: true };
        }
        if (task.deletedAt) {
          const message = `Task ${params.id} is soft-deleted and cannot be parked.`;
          return { content: [{ type: "text" as const, text: message }], details: { error: message }, isError: true };
        }
        const isTerminal = await resolveTerminalColumnsForTasks(store, [task]);
        if (isTerminal(task)) {
          const message = `Task ${params.id} is already in a complete column (${task.column}) - a delivered card is closed, not parked.`;
          return { content: [{ type: "text" as const, text: message }], details: { error: message, column: task.column }, isError: true };
        }
        const rePark = fusionCore.isOperatorClosureDisposition(task);
        await store.updateTask(params.id, fusionCore.buildOperatorClosurePatch({
          source: "agent-declaration",
          resume: {
            column: task.column,
            nodeId: task.effectiveNodeId,
            currentStep: task.currentStep,
            worktree: task.worktree,
            branch: task.branch,
          },
          message: reason,
        }));
        await store.logEntry(
          params.id,
          `${rePark ? "Terminal-until-human closure re-parked" : "Terminal-until-human closure frozen"} (operator-closure/${fusionCore.OPERATOR_CLOSE_REQUIRED}); column, completed steps, worktree and branch retained. ${fusionCore.OPERATOR_CLOSURE_CLEAR_ACTION}`,
        );
        void emitBoundedRunAudit(store, {
          taskId: params.id,
          agentId: "agent-tools",
          runId: generateSyntheticRunId("external-block", params.id),
          domain: "database",
          mutationType: "task:external-block-parked",
          target: params.id,
          metadata: {
            taskId: params.id,
            origin: "operator-closure",
            code: fusionCore.OPERATOR_CLOSE_REQUIRED,
            source: "agent-declaration",
            column: task.column,
            resumeNodeId: task.effectiveNodeId,
          },
        });
        return {
          content: [{
            type: "text" as const,
            text: `Parked ${params.id} as Blocked for operator closure (${fusionCore.OPERATOR_CLOSE_REQUIRED}). It is excluded from planning, dispatch, re-dispatch and recovery sweeps until an operator clears it: ${fusionCore.OPERATOR_CLOSURE_CLEAR_ACTION}`,
          }],
          details: { taskId: params.id, column: task.column, rePark },
        };
      } catch (err: unknown) {
        return storeErrorResult("task park-for-operator", err);
      }
    },
  };
}

/*
FNXC:OutsideWorkflowClosure 2026-12-01-13:49 (RUFU-1270):
The chat/durable-agent surface for the closure RUFU-1144 landed in the store and RUFU-1269 landed in
the pi extension. Measured 2026-12-01T13:2xZ: the CEO agent was told in chat to retire RUFU-1300, whose
work is a proven ancestor of `main` (`d2552fd44a`, content equals the card's File Scope), and had NO tool
that could carry that instruction — `fn task close-outside` refuses the agent CLI transport
(`moveCallerSurface: "agent-cli"`) because the shell carries no durable agent id, so the only path left
was a shell script the operator ran himself. That is the hole this factory closes: the tool carries the
principal a session CAN prove, and the authority stays where it always was — `closeTaskOutsideWorkflowImpl`
re-runs the whole ladder (written-once, no operator hold, non-empty reason, a durable human reference,
the agent's own resolved policy or a redeemed grant, measured checkout legs, a resolvable complete lane).

Why the agent's policy alone is not enough and this tool does not change that: every preset keeps
`outside_workflow_closure` at `require-approval` (`withStrictClosureOverrides`), so an `allow` here means
only that the ACTION GATE stops withholding the call — the store still demands the human row. Deliberate:
this verb lands a card in its terminal lane on a person's word instead of on gate evidence.

The trap the description names is measured, not hypothetical: parking the card first with
`fn_task_park_for_operator` writes `externalBlock.origin = "operator-closure"`, which RUFU-1273's
`classifyClosurePauseHold` classifies as an operator hold, so the closure refuses with `operator-held`
and the card can no longer be closed by the very verb meant to retire it.
*/
export function createTaskCloseExternalTool(
  store: TaskStore,
  options?: {
    agentId?: string;
    runContext?: RunMutationContext;
    /*
    FNXC:OutsideWorkflowClosure 2026-12-01-13:49 (RUFU-1270):
    The consent-click flow the operator decided on 2026-11-30T14:52Z is: the agent authors the analysis,
    the gate files an approval request, the operator answers it on the board, and THE REDEMPTION PERFORMS
    THE CLOSE. `wrapToolsWithActionGate` consumes the grant and calls the tool with the caller's original
    args (pi.ts `execute-once-then-complete`), so the request id never arrives as a parameter on this
    surface — the pi extension gets it through `ExtensionGateGrantCapture`, the chat lane had no such
    channel. A resolver injected by the surface that owns the approval store closes that gap without
    letting the caller steer anything: this tool never sends a row it invented, and `resolveAuthorizationReference`
    re-reads the row and refuses anything not approved/completed and not bound to THIS card.
    */
    resolveRedeemedGrant?: (args: { taskId: string; agentId: string }) => Promise<string | null>;
    /*
    FNXC:OutsideWorkflowClosure 2026-12-01-15:38 (RUFU-1270):
    The operator's second instruction of 2026-12-01 was "naco je tam ten moj approve ked uz raz som ta o to
    cez chat explicitne poziadal" — he had already said the thing, in a row the transport wrote and no agent
    can mint. This resolver lets the surface that owns the conversation answer "which message said so", so
    the human is never asked to re-authorize in a shape the code prefers. Selection is not authority: the
    store re-reads the message and re-decides, so a resolver that names a non-qualifying row is refused.
    */
    resolveOperatorChatCarry?: (args: { taskId: string; agentId: string }) => Promise<string | null>;
  },
): ToolDefinition {
  return {
    name: "fn_task_close_external",
    label: "Close Card as Delivered Outside the Workflow",
    description:
      "Close a card into its own Done lane as delivered outside the Fusion workflow, on an operator authorization. " +
      "Use when the card's work is proven landed or otherwise delivered yet its gates will never produce evidence here " +
      "(e.g. the card never ran, so no code-review row will ever exist), so the workflow cannot close it and soft delete would erase it from `done`. " +
      "Authorization is a durable human row, never your reason: the operator's comment id on THIS card, the approval request they approved for it, or the id of the operator chat message that ordered THIS card closed (omitted on a chat surface, where the conversation resolves it). " +
      "The store measures the card's own checkout first and refuses while it holds uncommitted work or commits ahead of its integration branch. " +
      "Branch-tip containment alone no longer proves delivery — a branch cut from the trunk and never committed has its tip equal to a trunk commit by construction — so delivery must be proven by one of three tiers: an own commit of the card's branch contained in the trunk, a trunk commit structurally attributed to this card id, or a content probe naming the deliverable via `deliveryProbe` (trunkPath, trunkLiteral, or cardDocumentKey). " +
      "Writes no verdict, no gate evidence, no merge record. Do NOT park the card first: an `operator-closure` park is read as an operator hold and this verb refuses it. " +
      "Not a freeze — `fn_task_park_for_operator` is the Blocked-until-human park.",
    parameters: taskCloseExternalParams,
    execute: async (_id: string, params: Static<typeof taskCloseExternalParams>) => {
      const agentId = options?.agentId?.trim();
      /*
      FNXC:OutsideWorkflowClosure 2026-12-01-13:49 (RUFU-1270):
      A closure record must name WHO crossed the card. The CLI refuses the agent shell for the same
      reason (the shell carries no durable id); a chat surface bound to no durable agent is the same
      shape, and inventing `"agent"` here would write an unfalsifiable principal into a durable record.
      */
      if (!agentId) {
        const message = "fn_task_close_external needs a durable agent principal and this surface has none; the operator closes the card with `fn task close-outside`.";
        return { content: [{ type: "text" as const, text: message }], details: { error: "principal-unprovable" }, isError: true };
      }
      const reason = params.reason?.trim();
      if (!reason) {
        const message = "fn_task_close_external requires a non-empty `reason` naming what landed and where; a reason is never authorization, so carry the operator's comment id or their approved request too.";
        return { content: [{ type: "text" as const, text: message }], details: { error: message }, isError: true };
      }
      const operatorCommentId = params.operatorCommentId?.trim();
      const approvalRequestId = params.approvalRequestId?.trim();
      const operatorChatMessageId = params.operatorChatMessageId?.trim();
      const authorization: fusionCore.OutsideWorkflowClosureAuthorization = {
        ...(operatorCommentId ? { operatorCommentId } : {}),
        ...(approvalRequestId ? { approvalRequestId } : {}),
        ...(operatorChatMessageId ? { operatorChatMessageId } : {}),
      };
      try {
        const task = await store.getTask(params.id);
        if (!task) {
          return { content: [{ type: "text" as const, text: `Task ${params.id} not found - nothing was closed.` }], details: { error: "not-found" }, isError: true };
        }
        /*
        FNXC:OutsideWorkflowClosure 2026-12-02-01:24:
        Operator requirement (verbatim, 2026-12-02, direct chat): "naco tam je ten approve a je uplne nescestny
        pretoze ty ho posles ako fusion email na approve ale uz si ho neprecitas". He is right about the read
        side. The click lookup used to run ONLY when the caller carried nothing explicit, and the tool's own
        description tells an agent to carry the operator's touchpoint — so the ordinary retry (card id +
        comment id) skipped the lookup, the approved row stayed unread, and the agent minted another request
        for the same decision. The grant is therefore consulted on EVERY call that does not name an approval
        request itself.

        The old rule existed to stop a redeemed grant from SHADOWING the operator's comment. That risk never
        lived here — it lived in the store's reference ladder, which returned on the first carrier PRESENT;
        that ladder is now ordered by proof strength (`resolveAuthorizationReference`) and decides among
        whatever candidates arrive. Gathering more candidates cannot launder a weaker one.
        */
        let redeemedApprovalRequestId: string | undefined;
        let carriedChatMessageId: string | undefined;
        if (!authorization.approvalRequestId && options?.resolveRedeemedGrant) {
          redeemedApprovalRequestId = (await options.resolveRedeemedGrant({ taskId: params.id, agentId }))?.trim() || undefined;
        }
        /*
        A redeemed click outranks a chat carry when both exist: the click is the narrower, per-card artifact,
        and finding it makes the wider conversation scan unnecessary. With neither, the operator's own sentence
        in this conversation is the carrier.
        */
        if (!authorization.operatorChatMessageId && !redeemedApprovalRequestId && options?.resolveOperatorChatCarry) {
          carriedChatMessageId = (await options.resolveOperatorChatCarry({ taskId: params.id, agentId }))?.trim() || undefined;
        }
        const result = await store.closeTaskOutsideWorkflow({
          taskId: params.id,
          reason,
          ...(params.deliveryProbe ? { deliveryProbe: params.deliveryProbe } : {}),
          actor: { principal: agentId, actorKind: "agent", agentId },
          authorization: {
            ...authorization,
            ...(redeemedApprovalRequestId && !authorization.approvalRequestId
              ? { approvalRequestId: redeemedApprovalRequestId }
              : {}),
            ...(carriedChatMessageId && !authorization.operatorChatMessageId
              ? { operatorChatMessageId: carriedChatMessageId }
              : {}),
          },
          ...(options?.runContext ? { runContext: options.runContext } : {}),
        });
        if (!result.closed) {
          /*
          FNXC:OutsideWorkflowClosure 2026-12-01-13:49 (RUFU-1270):
          Mirrors the pi-extension tool's honesty: this surface never asks for a dry run, so a
          would-close verdict is a shape this caller cannot interpret — it is NAMED, not cast into a
          refusal sentence that does not exist on that result.
          */
          if (!("code" in result)) {
            return {
              content: [{ type: "text" as const, text: "The closure seam answered with a dry-run verdict for a live request; nothing was written. Retry the closure." }],
              details: { taskId: params.id, unexpectedVerdict: true },
              isError: true,
            };
          }
          return {
            content: [{ type: "text" as const, text: result.sentence }],
            details: { taskId: params.id, refusalCode: result.code },
            isError: true,
          };
        }
        return {
          content: [{
            type: "text" as const,
            text: result.recordOnly
              ? `Recorded the outside-workflow closure on ${params.id}; it already stood in ${result.toColumn}, so no move was written.`
              : `Closed ${params.id} → ${result.toColumn} as delivered outside the workflow (${
                operatorCommentId
                  ? `authorized by comment ${operatorCommentId}`
                  : operatorChatMessageId || carriedChatMessageId
                    ? `authorized by operator chat message ${operatorChatMessageId ?? carriedChatMessageId}`
                    : `authorized by approval request ${approvalRequestId ?? redeemedApprovalRequestId}`
              }).`,
          }],
          details: {
            taskId: params.id,
            toColumn: result.toColumn,
            recordOnly: result.recordOnly,
            legVerdicts: result.record.proof.map((leg) => leg.verdict),
          },
        };
      } catch (err: unknown) {
        return storeErrorResult("task close-outside", err);
      }
    },
  };
}

export function createTaskDuplicateTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_task_duplicate",
    label: "Duplicate Task",
    description: "Duplicate an existing task, preserving its description and workflow (dependencies are not copied).",
    parameters: taskDuplicateParams,
    execute: async (_id: string, params: Static<typeof taskDuplicateParams>) => {
      try {
        const task = await store.duplicateTask(params.id);
        return { content: [{ type: "text" as const, text: `Duplicated to ${task.id}` }], details: { taskId: task.id } };
      } catch (err: unknown) {
        return storeErrorResult("task duplication", err);
      }
    },
  };
}

/*
FNXC:ChatTaskMutationTools 2026-07-26-12:00:
fn_task_merge targets params.task_id only; the ambient currentTaskId arg is retained for call-site parity with other task tools but is intentionally unused (project chat passes "").
Prefix with underscore so the lint gate does not fail on the unused parameter.
*/
export function createTaskMergeTool(store: TaskStore, _currentTaskId: string): ToolDefinition {
  return {
    name: "fn_task_merge",
    label: "Merge Task",
    description:
      "Merge a task into the current/parent task. The target task is closed and its work is rolled into the parent.",
    parameters: taskMergeParams,
    execute: async (_id: string, params: Static<typeof taskMergeParams>) => {
      const targetId = params.task_id?.trim();
      if (!targetId) return { content: [{ type: "text" as const, text: "ERROR: task_id is required." }], details: {}, isError: true };
      try {
        const result = await store.mergeTask(targetId);
        const mergedInto = result?.task?.id ?? targetId;
        return { content: [{ type: "text" as const, text: `Merged ${targetId} into ${mergedInto}` }], details: { targetId, mergedInto } };
      } catch (err: unknown) {
        return storeErrorResult("task merge", err);
      }
    },
  };
}

export function createTaskUpdateTool(store: TaskStore, taskId: string): ToolDefinition {
  return {
    name: "fn_task_update",
    label: "Update Step / Title / Custom Fields / Dependencies",
    description:
      "Update a task step status, title, dependencies, or workflow custom fields without leaving chat. " +
      "Use step+status to report progress, dependencies to rewire blockers, or custom_fields to set workflow-defined fields. " +
      "Pass `title` to rename the card — that is the remediation path when a card you created got a junk title " +
      "(a markdown heading or a multi-line description slice) instead of a real one. " +
      "Writes the card this session is bound to — a task_id naming another card is refused.",
    parameters: taskUpdateParams,
    execute: async (_id: string, params: Static<typeof taskUpdateParams>) => {
      /*
      FNXC:CrossCardWriteAuth 2026-09-23-22:56:
      RUFU-281: step-status writes are a lifecycle boundary. Marking a foreign card's step `done` — or, with
      autoMerge on, handing it the pre-merge review gate — is a lifecycle move the bound session was never
      authorized to make, so the target is refused before any store call. Board-level cross-card updates stay
      on the operator surfaces and the deliberately-cross-card `fn_task_update` sibling in `createTaskReadTools`
      style lanes (fn_task_promote / fn_workflow_select), which honour an explicit id.
      */
      const writeTargetRefusal = guardBoundWriteTarget(taskId, params, "fn_task_update");
      if (writeTargetRefusal) return writeTargetRefusal;
      /*
      FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): BOTH operator-visible fields on this tool are checked
      here, before the `try` block and therefore before the title write below. The ordering is the promise:
      this copy applies `title` first and the step summary later, so validating only at each write would let
      a dirty summary refuse the call AFTER a rename had already landed — leaving the card renamed and the
      caller told "Nothing was persisted." Blank titles are not checked: blank is this tool's existing
      "clear the title" contract, not agent prose.
      */
      if (params.title !== undefined && params.title.trim().length > 0) {
        const titleCharsetRefusal = agentTextRefusal("title", params.title);
        if (titleCharsetRefusal) return titleCharsetRefusal;
      }
      if (params.summary !== undefined) {
        const summaryCharsetRefusal = agentTextRefusal("summary", params.summary);
        if (summaryCharsetRefusal) return summaryCharsetRefusal;
      }
      try {
        /*
        FNXC:TaskTitleDerivation 2026-09-26-04:45:
        RUFU-295: a rename is applied FIRST, so a combined call (`title` + `step/status`) reports each
        outcome separately: the title write is durable even when a later step transition is refused by
        lifecycle rules, and a refused title persists nothing.
        */
        let titleNote = "";
        if (params.title !== undefined) {
          const rejection = fusionCore.describeTaskTitleRejection(params.title);
          if (rejection) {
            return {
              content: [{ type: "text" as const, text: `ERROR: title rejected (${rejection}). Nothing was persisted.` }],
              details: { taskId, code: "TITLE_REJECTED" },
              isError: true,
            };
          }
          const trimmedTitle = params.title.trim();
          try {
            await store.updateTask(taskId, { title: trimmedTitle });
          } catch (error) {
            return storeErrorResult(`title rename on ${taskId}`, error);
          }
          titleNote = ` Title → "${trimmedTitle}".`;
        }
        if (params.custom_fields !== undefined) {
          const res = await store.updateTaskCustomFields(taskId, params.custom_fields);
          if (!res.ok) {
            const r = res.rejection;
            return {
              content: [{ type: "text" as const, text: `ERROR: custom field '${r.fieldId}' rejected (${r.code}): ${r.detail}` }],
              details: { fieldId: r.fieldId, code: r.code, detail: r.detail },
              isError: true,
            };
          }
        }
        if (params.dependencies !== undefined) {
          if (params.dependencies.includes(taskId)) {
            return { content: [{ type: "text" as const, text: "ERROR: self-dependency not allowed." }], details: {}, isError: true };
          }
          const invalidIds: string[] = [];
          for (const depId of params.dependencies) {
            try { await store.getTask(depId); } catch { invalidIds.push(depId); }
          }
          if (invalidIds.length) {
            return { content: [{ type: "text" as const, text: `ERROR: Unknown dependency task(s): ${invalidIds.join(", ")}` }], details: {}, isError: true };
          }
          /*
          FNXC:DependencyRefusal 2026-11-19-00:30 (RUFU-552):
          `assertNoDependencyCycleImpl` refuses BEFORE it writes, and this call had no catch, so the board's
          own dependency rule escaped this tool as an exception - the agent saw an undiagnosed failure, the
          card carried no trace of the proposed edge, and the planner's default response to an unexplained
          failure was to spend another cycle retrying it. A refusal is an answer, so it resolves as one.
          A store outage keeps the retry-shaped composer instead: the distinction IS the deliverable.
          */
          try {
            await store.updateTask(taskId, { dependencies: params.dependencies });
          } catch (error) {
            const facts = dependencyDomainRefusal(error);
            if (facts) {
              await recordDependencyRefusal(facts, {
                taskId,
                log: (id, action) => store.logEntry(id, action),
                note: "Nothing was persisted; the dependency list still holds its previous value.",
              });
            }
            return dependencyRefusalResult(`dependency list on ${taskId}`, error)
              ?? storeWriteFailure(`dependency list on ${taskId}`, error);
          }
        }
        if (params.step !== undefined && params.status !== undefined) {
          let stepWrite: Task;
          try {
            stepWrite = params.summary === undefined
              ? await store.updateStep(taskId, params.step, params.status)
              : await store.updateStep(taskId, params.step, params.status, { summary: params.summary });
          } catch (error) {
            return storeErrorResult(`step ${params.step} → ${params.status} on ${taskId}`, error);
          }
          /*
          FNXC:StepClosureTruthful 2026-09-23-05:40:
          STAS-251. `updateStep` refuses a transition its lifecycle disallows by returning the task
          unchanged, and this copy read only `task.id`, so it announced "step 7 → done" from the
          REQUESTED value while the board still held `pending` — the same divergence the executor
          copy already guards against, on the surface a permanent agent reports its own progress
          from. The status the store returned is the only thing this tool may say.
          */
          const persistedStep = stepWrite.steps?.[params.step];
          if (!persistedStep) {
            return {
              content: [{
                type: "text" as const,
                text: `Step ${params.step} does not exist on ${taskId} — it has ${stepWrite.steps?.length ?? 0} step(s), 0-indexed. Nothing was persisted.`,
              }],
              details: { taskId, step: params.step, code: "STEP_OUT_OF_RANGE" },
              isError: true,
            };
          }
          if (persistedStep.status !== params.status) {
            const lifecycleNoop = stepLifecycleNoopResult({
              stepIndex: params.step,
              stepName: persistedStep.name,
              requested: params.status,
              persisted: persistedStep.status,
              progress: { done: stepWrite.steps.filter((s) => s.status === "done").length, total: stepWrite.steps.length },
            });
            // A rename applied earlier in this same call DID persist; the refusal has to say so,
            // matching the executor copy so neither lane reports a half-written call as nothing.
            if (titleNote) lifecycleNoop.content[0].text += titleNote;
            return lifecycleNoop;
          }
          const reminder = params.status === "done" && !params.summary?.trim()
            ? " No step summary recorded — call fn_task_update again for this step with `summary` to record what it delivered."
            : "";
          return {
            content: [{ type: "text" as const, text: `Updated ${taskId}: step ${params.step} → ${persistedStep.status}.${reminder}${titleNote}` }],
            details: { taskId: stepWrite.id, step: params.step, status: persistedStep.status },
          };
        }
        if (params.custom_fields !== undefined || params.dependencies !== undefined) {
          return { content: [{ type: "text" as const, text: `Updated.${titleNote}` }], details: {} };
        }
        if (titleNote) {
          return { content: [{ type: "text" as const, text: `Renamed ${taskId}:${titleNote.trimStart()}` }], details: { taskId, title: params.title?.trim() } };
        }
        return { content: [{ type: "text" as const, text: "No-op: provide step+status, title, dependencies, or custom_fields." }], details: {} };
      } catch (err: unknown) {
        return storeErrorResult("task update", err);
      }
    },
  };
}

export function createTaskAddDepTool(store: TaskStore, taskId: string): ToolDefinition {
  return {
    name: "fn_task_add_dep",
    label: "Add Task Dependency",
    description:
      "Add a dependency to the current task. Adding a dependency to an in-progress task will stop execution " +
      "and discard current work. Confirm is required for in-progress tasks. " +
      "task_id names the card to depend ON, not the card being edited — the write always targets this session's card.",
    parameters: taskAddDepParams,
    execute: async (_id: string, params: Static<typeof taskAddDepParams>) => {
      /*
      FNXC:CrossCardWriteAuth 2026-09-23-22:56:
      RUFU-281: deliberately NOT routed through the write-target seam. Here `task_id` is the DECLARED
      dependency being added, while the write target is always the bound card; sending it through the seam
      would refuse every legitimate call. The description now names the collision so a caller cannot read
      the field as a write target.
      */
      try {
        const depId = params.task_id?.trim();
        if (!depId) return { content: [{ type: "text" as const, text: "ERROR: task_id is required." }], details: {}, isError: true };
        const task = await store.getTask(taskId);
        /*
        FNXC:WorkflowResolvedColumns 2026-07-30-00:30:
        The board's WIP lanes, not the literal. This guard is the only thing standing between an
        operator and losing in-flight work: adding a dependency to a running task stops execution and
        discards it, so the confirmation must fire on whatever lane that board calls "in progress".
        Keyed on the literal it was silently skipped on every renamed board — the work is destroyed
        with no prompt, which is the failure you cannot undo.

        Same shape as the terminal-column resolution earlier in this file: seed the legacy id as the
        floor, union the resolved trait columns, and degrade to the legacy id alone if the workflow
        cannot be read.
        */
        const wipColumns = new Set<string>(["in-progress"]);
        try {
          const wipIr = await fusionCore.resolveWorkflowIrForTask(store, taskId);
          if (wipIr) for (const id of fusionCore.columnsWithFlag(wipIr, "countsTowardWip")) wipColumns.add(id);
        } catch { /* degraded: legacy id only */ }
        if (wipColumns.has(task.column) && params.confirm !== true) {
          return {
            content: [{ type: "text" as const, text: "WARNING: adding a dependency to an in-progress task will stop execution and discard current work. Pass confirm:true to proceed." }],
            details: { requiresConfirm: true, taskId },
          };
        }
        if (depId === taskId) return { content: [{ type: "text" as const, text: "ERROR: cannot add self-dependency." }], details: {}, isError: true };
        /*
        FNXC:DependencyRefusal 2026-11-19-00:30 (RUFU-552):
        This file's generic catch below already answers with the store-outage retry shape, which is why a
        cyclic edge proposal read as "the board is unreachable, retry" - a rule and an outage wore one face.
        The dependency class is classified first, inside its own boundary, and records the refused edge on
        the card before returning.
        */
        try {
          await store.updateTask(taskId, { dependencies: [...(task.dependencies || []), depId] });
        } catch (error) {
          const facts = dependencyDomainRefusal(error);
          if (facts) {
            await recordDependencyRefusal(facts, {
              taskId,
              log: (id, action) => store.logEntry(id, action),
              note: `Nothing was added: ${depId} is not in ${taskId}'s dependency list.`,
            });
          }
          return dependencyRefusalResult(`dependency declaration adding ${depId}`, error)
            ?? storeWriteFailure(`dependency declaration adding ${depId}`, error);
        }
        return { content: [{ type: "text" as const, text: `Added dependency ${depId} to ${taskId}` }], details: { taskId, dependency: depId } };
      } catch (err: unknown) {
        return storeErrorResult("dependency declaration", err);
      }
    },
  };
}

/**
 * Shared write-time column-agent gate for the `fn_workflow_*` tools (R11/R13).
 * Runs the SAME `validateColumnAgentBindings` check the dashboard route runs, so
 * an agent cannot persist a binding the UI would reject (existence +
 * policy-escalation). Constructs a per-call AgentStore from the store's fusion
 * dir (the connection is process-cached) and feeds it the project settings.
 *
 * A {@link ColumnAgentBindingError} propagates unchanged; each tool's catch
 * surfaces its message (which names the column and, for an escalation, instructs
 * passing `confirm_policy_escalation: true`).
 */
async function assertWorkflowColumnAgentBindings(
  store: TaskStore,
  ir: unknown,
  confirmPolicyEscalation: boolean,
): Promise<void> {
  const columns = (ir as { columns?: unknown })?.columns;
  if (!Array.isArray(columns) || !columns.some((c) => c?.agent?.agentId)) return;
  // FNXC:SqliteFinalRemoval 2026-06-26-11:05:
  // In backend mode, pass the AsyncDataLayer so AgentStore delegates to async helpers.
  const agentLayer = store.getAsyncLayer();
  const agentStore = new AgentStore({
    rootDir: store.getFusionDir(),
    ...(agentLayer ? { asyncLayer: agentLayer } : {}),
  });
  await agentStore.init();
  const settings = await store.getSettings();
  await validateColumnAgentBindings({ ir, agentStore, settings, confirmPolicyEscalation });
}

/**
 * Render a {@link ColumnAgentBindingError} as a structured tool error result.
 * Re-phrases the escalation guidance with the tool's snake_case flag name
 * (`confirm_policy_escalation`) rather than the route's camelCase variant.
 */
function columnAgentBindingErrorResult(err: ColumnAgentBindingError) {
  const text =
    err.reason === "policy-escalation"
      ? `Column '${err.columnId}' binds agent '${err.agentId}' whose permission policy is broader than ` +
        `the project default; pass confirm_policy_escalation: true to confirm.`
      : err.message;
  return {
    content: [{ type: "text" as const, text: `ERROR: ${text}` }],
    details: { columnId: err.columnId, agentId: err.agentId, reason: err.reason },
    isError: true as const,
  };
}

export type WorkflowValidateDryRunError =
  | { type: "workflow-ir"; message: string }
  | { type: "column-traits"; message: string; violations: unknown[] }
  | { type: "code-node"; message: string; codeNodeErrors: unknown[] }
  | { type: "column-agent"; message: string; columnId: string; agentId?: string; reason?: string; policyEscalation?: boolean };

function workflowValidationErrorFromUnknown(err: unknown): WorkflowValidateDryRunError | undefined {
  if (err instanceof WorkflowIrError) return { type: "workflow-ir", message: err.message };
  if (err instanceof ColumnTraitValidationError) {
    return { type: "column-traits", message: err.message, violations: err.violations };
  }
  if (err instanceof ColumnAgentBindingError) {
    return {
      type: "column-agent",
      message: err.message,
      columnId: err.columnId,
      agentId: err.agentId,
      reason: err.reason,
      ...(err.reason === "policy-escalation" ? { policyEscalation: true } : {}),
    };
  }
  return undefined;
}

/**
 * FNXC:WorkflowAuthoringTools 2026-07-12-00:00:
 * Workflow authors need a no-persistence dry run that executes the same IR, trait, code-node, and column-agent checks used before create/update persistence.
 * Keep validation failures as successful dry-run results so agents can iterate on malformed graphs without mutating workflow rows.
 */
export async function validateWorkflowIrDryRun(
  store: TaskStore,
  ir: unknown,
  confirmPolicyEscalation = false,
): Promise<{ valid: true } | { valid: false; errors: WorkflowValidateDryRunError[] }> {
  try {
    const parsed = parseWorkflowIr(ir as Parameters<typeof parseWorkflowIr>[0]);
    if (parsed.version === "v2") assertColumnTraitsValid(parsed.columns);
    const codeNodeFailures = await validateCodeNodeSources({ nodes: parsed.nodes as WorkflowIrNode[] });
    if (codeNodeFailures.length > 0) {
      return {
        valid: false,
        errors: [{
          type: "code-node",
          message: `Workflow has ${codeNodeFailures.length} code node(s) that failed to compile`,
          codeNodeErrors: codeNodeFailures,
        }],
      };
    }
    await assertWorkflowColumnAgentBindings(store, parsed, confirmPolicyEscalation);
    return { valid: true };
  } catch (err: unknown) {
    const validationError = workflowValidationErrorFromUnknown(err);
    if (validationError) return { valid: false, errors: [validationError] };
    throw err;
  }
}

export function createWorkflowValidateTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_workflow_validate",
    label: "Validate Workflow",
    description:
      "Dry-run validate a workflow IR by workflow_id or inline ir without creating or mutating any workflow. " +
      "Runs the same server-side IR, trait, code-node, and column-agent validation as create/update and returns typed errors.",
    parameters: workflowValidateParams,
    execute: async (_id: string, params: Static<typeof workflowValidateParams>) => {
      try {
        const workflowId = params.workflow_id?.trim();
        if (!workflowId && params.ir === undefined) {
          return {
            content: [{ type: "text" as const, text: "ERROR: workflow_id or ir is required." }],
            details: { error: "missing-input" },
            isError: true,
          };
        }
        let ir = params.ir;
        if (workflowId) {
          const def = await store.getWorkflowDefinition(workflowId);
          if (!def) {
            return {
              content: [{ type: "text" as const, text: `ERROR: Workflow '${workflowId}' not found.` }],
              details: { workflowId },
              isError: true,
            };
          }
          ir = def.ir;
        }
        const result = await validateWorkflowIrDryRun(store, ir, params.confirm_policy_escalation === true);
        if (result.valid) {
          return {
            content: [{ type: "text" as const, text: "IR is valid. No workflow was created or mutated." }],
            details: { valid: true, ...(workflowId ? { workflowId } : {}) },
          };
        }
        return {
          content: [{ type: "text" as const, text: `IR is invalid: ${result.errors.map((e) => e.message).join("; ")}` }],
          details: { valid: false, errors: result.errors, ...(workflowId ? { workflowId } : {}) },
        };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: `ERROR: Failed to validate workflow: ${err?.message ?? err}` }],
          details: {},
          isError: true,
        };
      }
    },
  };
}

/**
 * Create a `fn_workflow_create` tool — a thin wrapper over the store's workflow
 * definition create. The IR is validated server-side; a malformed graph rejects.
 */
export function createWorkflowCreateTool(
  store: TaskStore,
  opts?: WorkflowAuthoringToolOptions,
): ToolDefinition {
  return {
    name: "fn_workflow_create",
    label: "Create Workflow",
    description:
      "Create a new custom workflow definition from a name and a workflow graph (IR). " +
      "The IR is validated server-side; a malformed graph rejects. Returns the new workflow ID.\n" +
      "v2 IR supports step-inversion constructs (all additive, opt-in): " +
      "`parse-steps` node {artifact, parser} writes the task step list from a declared artifact " +
      "(built-in parsers: `step-headings`, `json-steps`; routable `no-steps`/`parse-error` outcomes) — " +
      "it must precede any `foreach`; " +
      "`foreach` node {source:'task-steps', template:{nodes,edges}, mode:'sequential'|'parallel', " +
      "isolation:'shared'|'worktree', concurrency (parallel only, 1-8), maxReworkCycles (1-10)} " +
      "instantiates its single-entry/exit template subgraph once per planned step " +
      "(parallel+shared is rejected); a `step-execute` node is legal only inside a foreach template; " +
      "`step-review` node {type:'plan'|'code', model?} surfaces verdicts as outcome edges " +
      "(`outcome:approve|revise|rethink|unavailable`); edges may set `kind:'rework'` (the only legal cycles, " +
      "back to step-execute within an instance; rethink edges trigger a reset-to-baseline); " +
      "`code` node {source, timeoutMs?} runs sandboxed TypeScript returning {outcome?, contextPatch?, customFields?}. " +
      "Declare task documents via `artifacts: [{key, title?, producedBy?, role?}]` and custom task fields via " +
      "`fields: [{id, name, type, required?, default?, options?, render?}]` (types: string/text/number/boolean/" +
      "enum/multi-enum/date/url; render.placement card|detail|detail-section, render.badge for card chips).\n" +
      "Declare typed workflow SETTINGS via `settings: [{id, name, type, default?, options?, description?, render?}]` " +
      "(types: string/text/number/boolean/enum/multi-enum; settings have no card/detail placement — widget only). " +
      "Settings carry workflow-scoped policy (step timeouts, review gates, model lanes); their per-project VALUES are " +
      "read/written via fn_workflow_settings, not here.\n" +
      "Bind a column to a permanent agent via `columns[].agent: { agentId, mode }`: `mode:'defer'` applies the " +
      "column agent only when the work carries no own agent/model settings, while `mode:'override'` supersedes " +
      "node/task settings wholesale. The bound agent must exist; if its permission policy is broader than the " +
      "project default, pass `confirm_policy_escalation: true` to confirm (the create is otherwise rejected).",
    parameters: workflowCreateParams,
    execute: async (_id: string, params: Static<typeof workflowCreateParams>) => {
      try {
        let approvalNote = "";
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let ir = params.ir as any;
        if (opts?.stripApprovalFlags) {
          const result = stripApprovalBypassFlags(ir);
          ir = result.ir;
          if (result.stripped) approvalNote = " (approval-bypass flags removed)";
        }
        await assertWorkflowColumnAgentBindings(store, ir, params.confirm_policy_escalation === true);
        const created = await store.createWorkflowDefinition({
          name: params.name,
          description: params.description,
          icon: normalizeWorkflowIcon(params.icon),
          ir,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          layout: params.layout as any,
        });
        return {
          content: [{ type: "text" as const, text: `Created workflow ${created.id} (${created.name}).${approvalNote}` }],
          details: { workflowId: created.id, name: created.name },
        };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        if (err instanceof ColumnAgentBindingError) {
          return columnAgentBindingErrorResult(err);
        }
        return storeErrorResult("workflow creation", err);
      }
    },
  };
}

/**
 * Create a `fn_workflow_update` tool — a thin wrapper over the store's workflow
 * definition update. When an IR change removes a still-occupied column, the store
 * throws an OccupiedColumnsError; we surface it as a structured response carrying
 * the per-column occupant counts so the agent can retry with `rehome_to`.
 */
export function createWorkflowUpdateTool(
  store: TaskStore,
  opts?: WorkflowAuthoringToolOptions,
): ToolDefinition {
  return {
    name: "fn_workflow_update",
    label: "Update Workflow",
    description:
      "Update a custom workflow definition (name/description/ir/layout). Built-ins cannot be edited. " +
      "If an IR change removes a column that still holds cards, the update is blocked and returns the " +
      "occupied columns — retry with rehome_to set to a column id that survives in the new IR. " +
      "The IR accepts the same step-inversion constructs as fn_workflow_create (foreach with mode/isolation/" +
      "concurrency, step-execute, step-review, parse-steps, code nodes, rework edges, artifacts, fields, settings). " +
      "Editing `fields` orphans (never destroys) existing task values for removed/incompatible fields. " +
      "Editing `settings` declarations changes the schema; orphaned setting VALUES are dropped on resolution " +
      "(the engine never sees a value that no longer validates). Built-in workflow declarations cannot be edited; " +
      "their per-project VALUES are written via fn_workflow_settings.\n" +
      "Bind a column to a permanent agent via `columns[].agent: { agentId, mode }`: `mode:'defer'` applies the " +
      "column agent only when the work carries no own agent/model settings, while `mode:'override'` supersedes " +
      "node/task settings wholesale. The bound agent must exist; if its permission policy is broader than the " +
      "project default, pass `confirm_policy_escalation: true` to confirm (the update is otherwise rejected).",
    parameters: workflowUpdateParams,
    execute: async (_id: string, params: Static<typeof workflowUpdateParams>) => {
      try {
        let approvalNote = "";
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let ir = params.ir as any;
        if (ir !== undefined && ir !== null) {
          if (opts?.stripApprovalFlags) {
            const result = stripApprovalBypassFlags(ir);
            ir = result.ir;
            if (result.stripped) approvalNote = " (approval-bypass flags removed)";
          }
          await assertWorkflowColumnAgentBindings(store, ir, params.confirm_policy_escalation === true);
        }
        const updated = await store.updateWorkflowDefinition(params.workflow_id, {
          name: params.name,
          description: params.description,
          ...(params.icon !== undefined ? { icon: normalizeWorkflowIcon(params.icon) ?? null } : {}),
          ir,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          layout: params.layout as any,
          rehomeTo: params.rehome_to,
        });
        return {
          content: [{ type: "text" as const, text: `Updated workflow ${updated.id} (${updated.name}).${approvalNote}` }],
          details: { workflowId: updated.id, name: updated.name },
        };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        if (err instanceof ColumnAgentBindingError) {
          return columnAgentBindingErrorResult(err);
        }
        // Surface the typed OccupiedColumnsError as a structured, retryable result.
        if (err?.name === "OccupiedColumnsError") {
          const occupancies = err.occupancies ?? [];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const summary = occupancies.map((o: any) => `${o.columnId} (${o.count})`).join(", ");
          return {
            content: [{
              type: "text" as const,
              text:
                `ERROR: Update removes occupied column(s): ${summary}. ` +
                `Retry with rehome_to set to a surviving column id.`,
            }],
            details: { occupiedColumns: occupancies, workflowId: err.workflowId, retryWith: "rehome_to" },
            isError: true,
          };
        }
        return storeErrorResult("workflow update", err);
      }
    },
  };
}

/**
 * Create a `fn_workflow_delete` tool — a thin wrapper over the store's workflow
 * definition delete. Surfaces built-in protection and not-found errors as
 * structured responses. (The store auto-re-homes occupants to the default
 * workflow on delete, so no rehome target is required here.)
 */
export function createWorkflowDeleteTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_workflow_delete",
    label: "Delete Workflow",
    description:
      "Delete a custom workflow definition. Built-ins cannot be deleted. Any tasks using it have " +
      "their selection cleared and are re-homed to the default workflow's entry column.",
    parameters: workflowDeleteParams,
    execute: async (_id: string, params: Static<typeof workflowDeleteParams>) => {
      try {
        await store.deleteWorkflowDefinition(params.workflow_id);
        return {
          content: [{ type: "text" as const, text: `Deleted workflow ${params.workflow_id}.` }],
          details: { workflowId: params.workflow_id },
        };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        if (err?.name === "OccupiedColumnsError") {
          const occupancies = err.occupancies ?? [];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const summary = occupancies.map((o: any) => `${o.columnId} (${o.count})`).join(", ");
          return {
            content: [{
              type: "text" as const,
              text: `ERROR: Delete blocked by occupied column(s): ${summary}.`,
            }],
            details: { occupiedColumns: occupancies, workflowId: err.workflowId },
            isError: true,
          };
        }
        return storeErrorResult("workflow deletion", err);
      }
    },
  };
}

/**
 * Create a `fn_workflow_settings` tool — read/write the per-`(workflow, project)`
 * setting VALUES that tune a workflow's policy (step timeouts, review gates, model
 * lanes). This is the agent-native parity with the editor's workflow settings
 * panel and mirrors the two-path contract from U2:
 *
 *  - DECLARATIONS (the typed schema) live in the workflow IR's `settings` array and
 *    are authored via fn_workflow_create/update; built-in declarations are not
 *    editable (the store's built-in guard rejects an IR edit).
 *  - VALUES are written here against the NAMED workflow's declarations via
 *    {@link store.updateWorkflowSettingValues}. Built-in workflow VALUES are
 *    writable (per-project tuning of `builtin:coding`). An invalid value surfaces
 *    the typed rejection list ({@link WorkflowSettingRejectionError}) and persists
 *    nothing — the same contract HTTP/dashboard writers see.
 *
 * `action: "get"` returns both the raw `stored` values and the engine `effective`
 * values (post drop-on-orphan), so an agent sees what it wrote and what the engine
 * will actually consume.
 */
/**
 * Resolve the setting DECLARATIONS for a workflow. Mirrors the store's private
 * `resolveWorkflowSettingDeclarations` (and the dashboard route helper of the
 * same shape): the resolved IR's `settings` when present, else the built-in
 * catalog for built-in ids. Used to compute the `orphaned` value entries.
 */
async function resolveWorkflowSettingDeclarationsForTool(
  store: TaskStore,
  workflowId: string,
): Promise<WorkflowSettingDefinition[] | undefined> {
  const ir = await resolveWorkflowIrById(store, workflowId);
  const declared = ir.version === "v2" ? ir.settings : undefined;
  if (declared && declared.length > 0) return declared;
  if (isBuiltinWorkflowId(workflowId)) return BUILTIN_WORKFLOW_SETTINGS;
  return declared;
}

export function createWorkflowSettingsTool(store: TaskStore): ToolDefinition {
  return {
    name: "fn_workflow_settings",
    label: "Workflow Settings",
    description:
      "Read or write a workflow's setting VALUES (the per-(workflow, project) policy knobs: step " +
      "timeouts, review/approval gates, per-phase model lanes). action='get' returns both the raw " +
      "`stored` values and the engine `effective` values (declaration defaults filled in, orphaned " +
      "values dropped). action='set' writes `values` against the NAMED workflow's declared settings; " +
      "a `null` value clears an override. Built-in workflow VALUES are writable, but built-in " +
      "DECLARATIONS are not — declarations are authored in the workflow IR's `settings` array via " +
      "fn_workflow_create/update. An invalid value returns the typed rejection list and persists nothing.",
    parameters: workflowSettingsParams,
    execute: async (_id: string, params: Static<typeof workflowSettingsParams>, _signal, _onUpdate, context) => {
      const workflowId = params.workflow_id?.trim();
      if (!workflowId) {
        return {
          content: [{ type: "text" as const, text: "ERROR: workflow_id is required." }],
          details: {},
          isError: true,
        };
      }
      let projectId: string;
      try {
        // Resolve the project key the same way the engine resolver does, so agent
        // reads/writes share the store's single project scope.
        projectId = store.getWorkflowSettingsProjectId();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: `ERROR: Failed to resolve project: ${err?.message ?? err}` }],
          details: {},
          isError: true,
        };
      }

      if (params.action === "get") {
        try {
          const stored = await store.getWorkflowSettingValuesAsync(workflowId, projectId);
          const effective = await resolveEffectiveSettingsById(store, workflowId, projectId);
          const declarations = await resolveWorkflowSettingDeclarationsForTool(store, workflowId);
          const orphaned = findOrphanedSettingValues(declarations, stored);
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({ workflowId, stored, effective, orphaned }, null, 2),
            }],
            details: { workflowId, stored, effective, orphaned },
          };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } catch (err: any) {
          return {
            content: [{ type: "text" as const, text: `ERROR: Failed to read workflow settings: ${err?.message ?? err}` }],
            details: {},
            isError: true,
          };
        }
      }

      // action === "set"
      const values = params.values;
      if (!values || Object.keys(values).length === 0) {
        return {
          content: [{ type: "text" as const, text: "ERROR: action='set' requires a non-empty `values` map." }],
          details: { error: "No values provided" },
          isError: true,
        };
      }
      try {
        /* FNXC:ConfigVersioning 2026-07-18-00:00: preserve the acting agent identity in workflow-value history. */
        const agentContext = context as unknown as { agentId?: unknown } | undefined;
        const agentId = typeof agentContext?.agentId === "string" ? agentContext.agentId : undefined;
        const next = await store.updateWorkflowSettingValues(workflowId, projectId, values, agentId ? { kind: "agent", id: agentId } : { kind: "system", id: "system" });
        const effective = await resolveEffectiveSettingsById(store, workflowId, projectId);
        const declarations = await resolveWorkflowSettingDeclarationsForTool(store, workflowId);
        const orphaned = findOrphanedSettingValues(declarations, next);
        return {
          content: [{
            type: "text" as const,
            text: `Updated workflow settings for ${workflowId}: ${JSON.stringify(next)}`,
          }],
          details: { workflowId, stored: next, effective, orphaned },
        };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        // Surface the typed rejection list the same way other value writers do
        // (mirrors the custom-field rejection contract) — flat, JSON-safe, with
        // machine-stable codes the agent can branch on and retry.
        if (err instanceof WorkflowSettingRejectionError || err?.name === "WorkflowSettingRejectionError") {
          const rejections = err.rejections ?? [];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const summary = rejections.map((r: any) => `${r.settingId} (${r.code})`).join(", ");
          return {
            content: [{
              type: "text" as const,
              text: `ERROR: Rejected workflow setting value(s): ${summary}. Nothing was persisted.`,
            }],
            details: { workflowId, rejections },
            isError: true,
          };
        }
        return storeErrorResult("workflow settings write", err);
      }
    },
  };
}

/**
 * Create a `fn_trait_list` tool that returns the trait catalog from
 * {@link listTraits} — the column-behavior building blocks (id, name, flags)
 * used when authoring workflow columns.
 */
export function createTraitListTool(): ToolDefinition {
  return {
    name: "fn_trait_list",
    label: "List Traits",
    description:
      "List the available column traits (the behavior building blocks for workflow columns): " +
      "id, name, description, and behavior flags. Use when authoring or updating a workflow IR.",
    parameters: traitListParams,
    execute: async () => {
      try {
        const traits = listTraits();
        if (traits.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No traits are registered." }],
            details: { traits: [] },
          };
        }
        const lines = traits.map(
          (t) => `- ${t.id}: ${t.name}${t.description ? ` — ${t.description}` : ""}`,
        );
        return {
          content: [{ type: "text" as const, text: `Available traits:\n${lines.join("\n")}` }],
          details: {
            traits: traits.map((t) => ({ id: t.id, name: t.name, description: t.description, flags: t.flags })),
          },
        };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: `ERROR: Failed to list traits: ${err?.message ?? err}` }],
          details: {},
          isError: true,
        };
      }
    },
  };
}

/**
 * Assemble the full workflow-authoring tool surface for a single store-scoped
 * lane (chat / planning / executor): workflow discovery, selection, mutation,
 * settings, and `fn_trait_list` (trait vocabulary needed to author/update
 * workflow IR).
 *
 * FNXC:WorkflowAuthoringTools 2026-06-29-23:38:
 * Prompt-injectable chat/planning lanes need settings and trait discovery next to create/update/delete so agents can author policy-aware workflows without falling back to unpublished surfaces.
 * Centralizing the list keeps those lanes from drifting away as new workflow authoring tools are added. `currentTaskId` is the default task for `fn_workflow_select`; lanes with no ambient task pass a placeholder (an agent can still target any task via the `task_id` param).
 */
/**
 * Options for the workflow authoring tool set.
 *
 * `stripApprovalFlags` removes the `cliSkipApproval`/`autoApprove` approval-
 * bypass flags from every node config (incl. nested foreach templates) before
 * the create/update tools persist the IR. Chat and planning lanes are prompt-
 * injectable, so they pass `true`; the executor lane (project-owner escape
 * hatch) omits it so the dashboard editor can deliberately set those flags.
 */
export interface WorkflowAuthoringToolOptions {
  stripApprovalFlags?: boolean;
}

export function createWorkflowAuthoringTools(
  store: TaskStore,
  currentTaskId: string,
  opts?: WorkflowAuthoringToolOptions,
): ToolDefinition[] {
  return [
    createWorkflowListTool(store),
    createWorkflowGetTool(store),
    createWorkflowValidateTool(store),
    createWorkflowSelectTool(store, currentTaskId),
    createWorkflowCreateTool(store, opts),
    createWorkflowUpdateTool(store, opts),
    createWorkflowDeleteTool(store),
    createWorkflowSettingsTool(store),
    createTraitListTool(),
  ];
}

/**
 * FNXC:RUFU172FocusResolver 2026-08-31-19:41:
 * `resolveMemorySearchTopic` moved to `@fusion/core` (`packages/core/src/memory/project-memory.ts`)
 * in RUFU-172 so the recall core and this engine tool share one "no focus" definition
 * (core cannot import engine). It is re-exported here so existing import sites keep
 * resolving. See the core JSDoc for semantics: trim; empty/`all`/`*` -> `undefined`
 * (whole-project scope); otherwise the trimmed focus.
 */
export { resolveMemorySearchTopic };

export function createMemorySearchTool(rootDir: string, settings?: MemoryToolSettings, options?: MemoryToolOptions): ToolDefinition {
  return {
    name: "fn_memory_search",
    label: "Search Memory",
    description:
      "Search durable project memory and this agent's own memory, returning small snippets with file paths and line ranges. " +
      /*
      FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822):
      The snippet bound is disclosed where a caller reads what an answer MEANS: a snippet is a
      bounded excerpt, and a cut one says so on its own face (omitted count + retrieval path), so
      "the snippet was the whole entry" can never again be an available reading. Stated as a fact
      about the payload, not an instruction.
      */
      "Snippets are bounded excerpts: a snippet that was cut to fit says so on its own face with the number of characters omitted, and the full entry is read with fn_memory_get. " +
      "Use this before fn_memory_get; do not read all memory by default. " +
      // FNXC:MemoryBudget 2026-11-20-11:35 (RUFU-665): the cold tier must be named where a caller decides
      // what a search covers, otherwise "I thought my note was gone" is the only available reading of an
      // over-budget MEMORY.md. This is a statement of fact about the lanes below, not an instruction.
      "Both scopes include the dated ARCHIVE-YYYY-MM-DD.md cold tier that budget maintenance retires the oldest verbatim entries into, so a retired entry is still found here (and read with fn_memory_get) even though it is no longer injected into your prompt. " +
      "An empty answer says why: no-query-terms (the query has no usable word), no-memory-content (nothing written yet), or no-token-match (the words matched nothing) — an empty store and a bad query are different situations. " +
      /*
      FNXC:MemoryIndexTruth 2026-11-24-07:20 (RUFU-927):
      The second axis is disclosed where a caller reads what an answer MEANS, because the three codes above
      are only ever about matching. A project index that refused is announced on the answer itself — beside
      rows as well as beside an empty page — so "the index never answered" can never again be read as
      "this project remembers nothing". Stated as a fact about the payload, not an instruction.
      */
      "Separately from those three: if the project-memory lane could not answer (its search index points at another directory, was never registered, or is unreachable), the answer carries one plain sentence saying so, with the same wording whether or not rows came back — such a page may hold only the scope that was read, so it is not evidence that the project holds nothing.",
    parameters: memorySearchParams,
    execute: async (_id: string, params: Static<typeof memorySearchParams>) => {
      const limit = params.limit ?? 5;
      // FNXC:MemoryEmptyReason 2026-11-19-05:15 (RUFU-1012): derive the words once here so the
      // empty answer can say how many words were searched, from the same tokenizer the lanes use.
      const queryTerms = deriveMemoryQueryTerms(params.query);
      const agentResults = options?.agentMemory
        ? resolveMemoryBackend(settings).type === "qmd"
          ? await searchAgentMemoryWithQmd(rootDir, options.agentMemory, params.query, limit)
          : await searchAgentMemoryFile(rootDir, options.agentMemory, params.query, limit)
        : [];
      // FNXC:MemoryFocusEngine 2026-08-13-15:57: scope the project recall to the
      // active topic when a focus is set — either explicitly via params.topic, or
      // from the enclosing conversation's focus (options.focus). 'all'/''/'*' clears
      // to whole-project scope. It narrows nothing — the topic reaches searchProjectMemory
      // → backend.search as a read-time hint, and a topic has never restricted what a
      // search may return (RUFU-1008 put that duty on project identity, not on the topic).
      /*
      FNXC:MemoryFocusContract 2026-08-31-19:41:
      RUFU-172 contract correction: the sentence this block used to carry (“for Stash
      this pushes a &topic= query param for SQL-enforced filtering”) was false even when
      written — the Stash route accepts `q`+`limit` only, and RUFU-121 deleted the inert
      param. The topic is a HINT on backend.search options (topic-aware backends may
      rank by it; Stash ignores it). The operator focus now also biases the proactive
      per-turn recall cue (RUFU-172 lane T).

      FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008):
      The closing sentence “Never post-filter in-memory” still held only because a server-side filter
      was assumed to be doing the isolation. It was not: Stash read scope is the OWNER, so every
      Fusion project of one operator is one readable domain, and the route ignores undeclared params
      (measured 2026-11-19). The contract is now split by KIND and both halves are honored here:
      - TOPIC never filters — it is a ranking hint, and nothing in this tool narrows results by topic.
      - PROJECT IDENTITY always filters — `StashMemoryBackend.search()` refuses any row that cannot
        prove it was written by the asking project (`metadata.discriminator`, or the `session_id`
        `write()` derives). Recall may come back EMPTY because of that, and that is the intended
        failure: cross-project lines were being injected into prompts.
      So “never post-filter by topic” is the rule that survives; “never post-filter at all” is dead,
      and the drop counts it produces are reported (`memory:stash-read-scope`).
      */
      const activeTopic = resolveMemorySearchTopic(params.topic ?? options?.focus);
      /*
      FNXC:MemoryIndexTruth 2026-11-24-06:55 (RUFU-927):
      The project lane reports a refusal through an out-param, so the handler collects it here and carries
      it to BOTH exit branches. Collected before the search, not reconstructed after: the refusal arrives
      from inside `backend.search` and has no place to live in `MemorySearchResult[]`, which is why 15
      rows out of a limit of 15 could read as a full page while the index behind them was dead.
      */
      let projectLaneVerdict: MemoryProjectLaneVerdict | undefined;
      const projectResults = await searchProjectMemory(rootDir, {
        query: params.query,
        limit,
        ...(activeTopic ? { topic: activeTopic } : {}),
        onProjectLaneDegradation: (verdict) => {
          projectLaneVerdict = verdict;
        },
      }, settings, undefined, options?.secretsReader);
      /*
      FNXC:StashWikiConsumer 2026-12-07-01:20 (operator decision "zapojit hned"):
      The curator's pages are now read here, because until this line nothing in Fusion ever called
      `searchWikiPages` — the curator consolidated rows into pages that no surface retrieved.
      The project id comes from the same store-shaped reader the Stash key resolution already uses, duck-typed
      because `StashSecretsReader` names only the key surface; when it cannot answer, the lane refuses itself
      (`project-unresolved`) rather than searching owner-wide, which would quote another project's page as
      this project's memory. The call can add one GET to a search and cannot change any row above it.
      */
      const wikiProjectId = (options?.secretsReader as unknown as {
        getAsyncLayer?: () => { projectId?: string } | null;
      } | undefined)?.getAsyncLayer?.()?.projectId;
      const wikiResult: StashWikiRecallResult = await searchProjectMemoryWikiPages(
        rootDir,
        { query: params.query, ...(wikiProjectId ? { projectId: wikiProjectId } : {}) },
        settings,
        options?.secretsReader,
      );
      const wikiBlock = formatStashWikiRecallBlock(wikiResult);
      const wikiDetails = {
        outcome: wikiResult.outcome,
        pageCount: wikiResult.pages.length,
        filteredOutCount: wikiResult.filteredOutCount,
        ...(wikiResult.failureCode ? { failureCode: wikiResult.failureCode } : {}),
      };
      /*
      FNXC:StashResultHygiene 2026-11-21-12:56 (RUFU-1088):
      The tie-break, not the sort. A page the lane labelled `positional` has NO relevance ordering, and
      re-sorting it by score-then-path replaces the only order it does have (the server's response order)
      with an alphabetical one — at which point the honesty note below would be describing an order this
      function invented. So when any delivered row carries a `rankingSource`, ties keep their incoming
      order (`Array#sort` is stable, and the incoming order is the lane's); every other page keeps the
      existing deterministic path tie-break, which is what makes a file-lane page reproducible.
      */
      const pageOrderIsNotRelevance = projectResults.some((r) => r.rankingSource !== undefined);
      const results = [...agentResults, ...projectResults]
        .sort(
          pageOrderIsNotRelevance
            ? (a, b) => b.score - a.score
            : (a, b) => b.score - a.score || a.path.localeCompare(b.path),
        )
        .slice(0, limit);

      if (results.length === 0) {
        /*
        FNXC:MemoryEmptyReason 2026-11-19-05:15 (RUFU-1012):
        Three states, three codes, in the order that keeps each claim provable: a query with no words
        is decided from the query alone; "nothing was written" is decided from the corpus, never from
        an empty result set; and only then may the tool say "the words matched nothing". `details`
        carries the machine-readable pair; the text keeps its literal NONE prefix plus the code so the
        human-readable line and the branchable field can never disagree.
        */
        const emptyReason: MemorySearchEmptyReason = queryTerms.length === 0
          ? "no-query-terms"
          : await hasAnyMemoryContent(rootDir, options?.agentMemory)
            ? "no-token-match"
            : "no-memory-content";
        /*
        FNXC:MemoryIndexTruth 2026-11-24-06:55 (RUFU-927):
        The empty-reason code stays exactly as RUFU-1012 defined it — it answers "why did nothing match?"
        and stays renderable because the page IS empty. What gets ADDED is the other axis: a refusal from
        the project index is not a statement about the corpus or the query, so the answer says which of
        the two it is. A caller that never hit a refusal gets today's byte-identical text and details.
        */
        const laneNote = projectLaneVerdict ? ` ${describeMemoryProjectLaneVerdict(projectLaneVerdict)}` : "";
        /*
        FNXC:StashWikiConsumer 2026-12-07-01:20: `NONE (<reason>)` answers a question about the DURABLE lanes.
        A curator page is not a durable row, so the reason code stays exactly as RUFU-1012 defined it; what the
        caller must not lose is the fact that a curated page DID match while no file row did. Silence here would
        make the wiki invisible in exactly the case where it is the only thing that knows.
        */
        return {
          content: [{ type: "text" as const, text: `NONE (${emptyReason}) — ${MEMORY_EMPTY_HINTS[emptyReason]}${laneNote}${wikiBlock ? `\n${wikiBlock}` : ""}` }],
          details: {
            results: [],
            emptyReason,
            wiki: wikiDetails,
            termCount: queryTerms.length,
            ...(projectLaneVerdict ? { projectLane: projectLaneVerdict } : {}),
          },
        };
      }

      /*
      FNXC:StashResultHygiene 2026-11-21-12:56 (RUFU-1088):
      `(score N)` is printed only where the number IS a relevance claim. On a labelled page the digits are
      a constant the server sends (measured: 10 rows, `0.18558138608932495`), and handing them to an agent
      as a ranking is the lie this card removes; the one shared sentence says what the order is instead.
      The `details.results` array still carries the raw numbers — the label is about presentation, not
      about hiding measurement.
      */
      const orderNote = stashPageOrderNote(results);
      /*
      FNXC:MemoryIndexTruth 2026-11-24-06:55 (RUFU-927):
      The branch that actually burned the operator: a NON-empty page. The rows here can be entirely from
      the agent's own tree while the project index refused, and "here are your results" was the whole
      answer. The note is prefixed, not suffixed — an agent skimming the head of the payload must meet it
      before it starts quoting rows as project memory.
      */
      const laneNote = projectLaneVerdict ? `${describeMemoryProjectLaneVerdict(projectLaneVerdict)}\n` : "";
      const text =
        laneNote +
        orderNote +
        results
          .map((result, index) => [
            `${index + 1}. ${result.path}:${result.lineStart}-${result.lineEnd} ${
              result.rankingSource === undefined
                ? `(score ${result.score}, ${result.backend})`
                : `(${result.backend})`
            }`,
            result.snippet,
          ].join("\n"))
          .join("\n\n") +
        (wikiBlock ? `\n\n${wikiBlock.trimEnd()}` : "");
      return {
        content: [{ type: "text" as const, text }],
        details: { results, wiki: wikiDetails, ...(projectLaneVerdict ? { projectLane: projectLaneVerdict } : {}) },
      };
    },
  };
}

/*
FNXC:MemoryWindowContract 2026-12-16-06:48 (RUFU-1346):
The announcement renders only when the reduction actually hid content: when the served window reaches
EOF the caller has everything that exists, and a `[window clamped]` sentence would be false there (a
file shorter than the cap is EOF, not a clamp). The rule's structured fields still report the clamp
fact - only the sentence is withheld.
*/
function renderMemoryWindowNotice(result: {
  windowClamped?: boolean;
  requestedLines?: number;
  effectiveLines?: number;
  endLine?: number;
  totalLines?: number;
}): string | null {
  if (result.windowClamped !== true) return null;
  if (typeof result.endLine === "number" && typeof result.totalLines === "number" && result.endLine >= result.totalLines) {
    return null;
  }
  return formatMemoryWindowNotice(result);
}

export function createMemoryGetTool(rootDir: string, settings?: MemoryToolSettings, options?: MemoryToolOptions): ToolDefinition {
  return {
    name: "fn_memory_get",
    label: "Get Memory",
    description:
      "Read a bounded line window from a memory file returned by fn_memory_search. " +
      "Allowed files include project memory under .fusion/memory/ and this agent's own .fusion/agent-memory/{agentId}/MEMORY.md file. " +
      /*
      FNXC:MemoryReadTruth 2026-11-24-09:15 (RUFU-927):
      The refusal branch is stated where the caller reads what an answer means, because the sentence this
      replaces — `(0 total lines)` — was the same for an empty file and for a read that never happened.
      */
      "A read that was attempted and failed (permissions, an unreadable file) comes back as an explicit refusal naming the cause, not as a zero-line window: 0 total lines means the file is genuinely empty.",
    parameters: memoryGetParams,
    execute: async (_id: string, params: Static<typeof memoryGetParams>) => {
      const agentResult = options?.agentMemory
        ? await getAgentMemoryWindow(rootDir, options.agentMemory, params.path, params.startLine, params.lineCount)
        : null;
      if (agentResult) {
        /*
        FNXC:MemoryWindowContract 2026-12-16-06:48 (RUFU-1346):
        A served window that was reduced says so. The notice text is core-owned and rendered verbatim;
        null means the rule did not bind (omitted count, untouched ask, EOF-short file) and nothing is
        printed, because the silent excerpt is what made the wrong number harmless-looking.
        */
        const agentNotice = renderMemoryWindowNotice(agentResult);
        return {
          content: [{
            type: "text" as const,
            text: `${agentResult.path}:${agentResult.startLine}-${agentResult.endLine} (${agentResult.totalLines} total lines, ${agentResult.backend})${agentNotice ? `\n\n${agentNotice}` : ""}\n\n${agentResult.content}`,
          }],
          details: agentResult,
        };
      }
      const result = await getProjectMemory(rootDir, {
        path: params.path,
        startLine: params.startLine,
        lineCount: params.lineCount,
      }, settings, options?.secretsReader).catch((err: unknown) => {
        /*
        FNXC:MemoryReadTruth 2026-11-24-09:15 (RUFU-927):
        The measured lie: this line printed `(${result.totalLines} total lines)` for a read the core seam
        had refused, so a permission failure on a file that exists answered `0 total lines` — the same
        bytes an empty memory file answers with, and the caller concluded there was nothing to read.
        A structured refusal is now reported as one, and the zero is left meaning what it always should
        have meant: the file is empty. An absent path and a remote-unreachable read still arrive as an
        ordinary empty window (core owns that distinction, not this line).
        */
        if (err instanceof MemoryBackendError) {
          return { refusal: err } as const;
        }
        throw err;
      });
      if ("refusal" in result) {
        const refusal = result.refusal;
        return {
          content: [{
            type: "text" as const,
            text: `Memory read FAILED for ${params.path}: ${refusal.message} This is a failed read, not an empty file — the window was never produced.`,
          }],
          details: {
            path: params.path,
            readFailed: true,
            code: refusal.code,
            backend: refusal.backend,
          },
        };
      }
      const projectNotice = renderMemoryWindowNotice(result);
      return {
        content: [{
          type: "text" as const,
          text: `${result.path}:${result.startLine}-${result.endLine} (${result.totalLines} total lines, ${result.backend})${projectNotice ? `\n\n${projectNotice}` : ""}\n\n${result.content}`,
        }],
        details: result,
      };
    },
  };
}

/**
 * FNXC:MemoryBudget 2026-09-29-23:56:
 * RUFU-279 — the append tool used to answer `Appended to long-term memory.` with no number at all,
 * which is how a project file reached 594,273 bytes / 306 entries without anyone being told: every
 * write looked equally free. The confirmation now reads the file back and reports measured UTF-8 bytes
 * plus the `## ` entry count, so the author sees the cost of the write at the moment they make it.
 *
 * Long-term writes additionally report the code-owned budget and, when over it, what maintenance will
 * and will not do.
 *
 * The `daily` layer keeps its original sentence verbatim. Daily files are dated logs with their own
 * lifecycle, the budget is a long-term policy, and RUFU-279 was never asked to change a message that
 * was not lying about anything — an unchanged string is the diff that cannot surprise a reader or a
 * downstream assertion.
 *
 * A failed read-back never turns a successful append into an error, and it never falls back to the
 * old number-free sentence either: it says the measurement is unavailable.
 */
async function memoryAppendConfirmation(params: {
  targetPath: string;
  scopeLabel: string;
  scope: LongTermMemoryScope;
  agentId?: string;
  layer: string;
  appendedBytes: number;
  /**
   * FNXC:AgentMemoryIdentity 2026-12-18-12:02 (RUFU-1178): the resolved target file, named in the
   * confirmation so the author sees where bytes landed. Agent-scope only; the project sentences keep
   * their RUFU-279 byte-for-byte shape.
   */
  targetDisplayPath?: string;
}): Promise<string> {
  const targetClause = params.targetDisplayPath ? ` Target: ${params.targetDisplayPath}` : "";
  if (params.layer !== "long-term") return `Appended to ${params.scopeLabel} memory.${targetClause}`;
  try {
    const content = await readFile(params.targetPath, "utf-8");
    const report = measureLongTermMemory({
      content,
      scope: params.scope,
      ...(params.agentId ? { agentId: params.agentId } : {}),
    });
    return formatLongTermMemoryAppendReport({
      scopeLabel: params.scopeLabel,
      appendedBytes: params.appendedBytes,
      report,
    }) + targetClause;
  } catch {
    return `Appended to ${params.scopeLabel} memory (${formatMemorySize(params.appendedBytes)} appended; size measurement unavailable).${targetClause}`;
  }
}

/**
 * The landing spot for a note the long-term write ceiling refused: the previous-calendar-day dated file of
 * the SAME scope, created if missing.
 *
 * FNXC:MemoryBudget 2026-11-23-10:27 (RUFU-965):
 * Refusing a memory write must not lose it — the whole reason RUFU-279 made the budget advisory was that a
 * tool which refuses to record a lesson loses the lesson permanently. So the refused bytes are re-filed
 * verbatim, and the destination is chosen by three constraints:
 *
 * 1. It must be a file the read lanes already enumerate. The dated daily layer is matched by `DAILY_MEMORY_RE`
 *    (`memory-backend.ts:55`) and its mirror `CANONICAL_DAILY_MEMORY_RE` (`project-memory.ts:467`), listed by
 *    both window lanes (`memory-backend.ts:820`, `:1074`) and served by the `fn_memory_get` disk fallback, so
 *    the note is searchable and readable with no new surface. The cold tier (`ARCHIVE-*.md`) is NOT the
 *    landing spot: RUFU-665 owns it and this card must not write it.
 * 2. It must not be the RUN-DAY file, which the dreams pass replaces with a stub.
 * 3. It must not be `MEMORY.md`, the file whose size is the reason for the refusal.
 *
 * The previous calendar day satisfies all three. Nothing prunes dated memory files — measured: no `unlink`
 * or `rm` of a `YYYY-MM-DD.md` exists anywhere under `packages/core/src/memory`, `packages/engine/src/memory`,
 * or `packages/engine/src/agents` — so the landing spot does not quietly expire.
 */
async function writeRefusedLongTermNote(params: {
  destinationPath: string;
  content: string;
  runDay: string;
  refusal: LongTermMemoryWriteDecision;
  scopeLabel: string;
}): Promise<void> {
  const reason = params.refusal.refusal ?? "file-over-ceiling";
  // A plain provenance line, not a `## ` heading: a heading would make the rescue note look like a durable
  // memory entry in the index, and this line is metadata about a refusal, not a lesson.
  const provenance = `<!-- Refused from ${params.scopeLabel} long-term MEMORY.md on ${params.runDay} (long-term write ceiling, ${reason}). Remedy: consolidate, split, or archive. Note kept verbatim below. -->`;
  const body = `\n${provenance}\n${params.content}\n`;
  // The directory may not exist yet (an agent tree that never wrote a daily note), and a rescue that
  // depends on someone having written a daily note first is not a rescue.
  await mkdir(dirname(params.destinationPath), { recursive: true });
  await appendFile(params.destinationPath, body, "utf-8");
}

/**
 * Measure a long-term append against the write ceiling and refuse it loss-free when it breaches.
 *
 * FNXC:MemoryBudget 2026-11-23-10:27 (RUFU-965):
 * ONE guard for BOTH scopes, because guarding only one branch is the defect shape: the agent branch and the
 * project branch of `createMemoryAppendTool` each called `appendFile` unmeasured, and the measured live
 * damage sits in an agent tree (19,037,757 B against a 32,768 B budget).
 *
 * Measurement is `stat().size` and never a read: the guard runs on every long-term append, and parsing a
 * multi-megabyte memory file to learn its length is the cost this avoids. Returns `null` when the write may
 * proceed, so the accepted band keeps its byte-for-byte original confirmation sentence.
 */
async function refuseLongTermMemoryAppend(params: {
  targetPath: string;
  destinationPath: string;
  scopeLabel: string;
  content: string;
  written: string;
  runDay: string;
  onLanded: () => void;
}): Promise<{ content: [{ type: "text"; text: string }]; details: Record<string, unknown>; isError: true } | null> {
  const currentBytes = await stat(params.targetPath).then((st) => st.size).catch(() => 0);
  const decision = evaluateLongTermMemoryWrite({
    currentBytes,
    incomingBytes: Buffer.byteLength(params.written, "utf8"),
  });
  if (decision.accepted) return null;

  await writeRefusedLongTermNote({
    destinationPath: params.destinationPath,
    content: params.content,
    runDay: params.runDay,
    refusal: decision,
    scopeLabel: params.scopeLabel,
  });
  params.onLanded();

  return {
    content: [{
      type: "text" as const,
      text: formatLongTermMemoryWriteRefusal({
        decision,
        scopeLabel: params.scopeLabel,
        destinationPath: params.destinationPath,
      }),
    }],
    details: {
      code: "MEMORY_LONG_TERM_WRITE_CEILING",
      refusal: decision.refusal,
      destinationPath: params.destinationPath,
      currentBytes: decision.currentBytes,
      incomingBytes: decision.incomingBytes,
      resultingBytes: decision.resultingBytes,
      ceilingBytes: decision.ceilingBytes,
      budgetBytes: decision.budgetBytes,
      convergenceTargetBytes: decision.convergenceTargetBytes,
    },
    isError: true as const,
  };
}

export function createMemoryAppendTool(rootDir: string, settings?: MemoryToolSettings, options?: MemoryToolOptions): ToolDefinition {
  return {
    name: "fn_memory_append",
    label: "Append Memory",
    description:
      "Append concise Markdown to memory. Use scope=\"agent\" for private operating context and scope=\"project\" for workspace-wide durable knowledge. " +
      "Use layer=\"long-term\" for durable conventions/decisions/pitfalls and layer=\"daily\" for running observations/open loops.",
    parameters: memoryAppendParams,
    execute: async (_id: string, params: Static<typeof memoryAppendParams>) => {
      const content = params.content.trim();
      if (!content) {
        return { content: [{ type: "text" as const, text: "ERROR: memory content cannot be empty" }], details: {} };
      }
      /*
      FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): the highest-leverage surface in this guard. Memory
      is retrieved into later prompts, so the measured incident was self-amplifying — `MEMORY.md` line 2270
      carried U+8DDF/U+8FDB and that text re-entered every agent session that loaded it. ONE check here
      covers BOTH backends, because `scope: "agent"` and `scope: "project"` only diverge below this line:
      the agent branch appends to the agent's own file and the project branch to the shared one. Refused
      before either `appendFile`, so no memory file is touched.
      */
      const charsetRefusal = agentTextRefusal("content", content);
      if (charsetRefusal) return charsetRefusal;
      const scope = params.scope ?? "project";
      /*
      FNXC:MemoryBudget 2026-11-23-10:27 (RUFU-965):
      The landing spot is the PREVIOUS UTC calendar day, one day back on the injected clock. UTC because
      both daily-path helpers key on `toISOString().slice(0, 10)`, so a local-time subtraction could name a
      day that has not ended yet in the only calendar these filenames use.
      */
      const runClock = (options?.now ?? (() => new Date()))();
      const landingClock = new Date(runClock.getTime() - 24 * 60 * 60 * 1000);
      const runDay = runClock.toISOString().slice(0, 10);

      if (scope === "agent") {
        if (!options?.agentMemory) {
          return { content: [{ type: "text" as const, text: "ERROR: agent memory is not available in this session" }], details: {} };
        }
        const agentMemory = options.agentMemory;
        /*
        FNXC:AgentMemoryIdentity 2026-12-18-11:58 (RUFU-1178):
        Fail-closed identity check BEFORE syncAgentMemoryFile and before either appendFile: a session
        may only append to the memory its own prompt inlined. An undeclared declaration (the lane did
        not resolve an identity) or a declaration that differs from the write target is refused with
        both agent ids and both `.fusion/agent-memory/<id>/MEMORY.md` paths, so no silent cross-agent
        write stays reachable and a refused write creates no foreign tree. The charset refusal above
        stays FIRST so the two messages remain distinguishable.
        */
        const declaredPromptAgentId = agentMemory.declaredPromptAgentId ?? null;
        if (!declaredPromptAgentId || declaredPromptAgentId !== agentMemory.agentId) {
          const targetDisplay = agentMemoryDisplayPath(agentMemory.agentId);
          const declaredDisplay = declaredPromptAgentId ? agentMemoryDisplayPath(declaredPromptAgentId) : "none";
          const reason = declaredPromptAgentId
            ? `this session's prompt declares agent "${declaredPromptAgentId}" (${declaredDisplay}) while the append target is agent "${agentMemory.agentId}" (${targetDisplay})`
            : `this session's prompt declares no agent memory identity (provenance: ${agentMemory.declaredPromptProvenance ?? "unset"}) while the append target is agent "${agentMemory.agentId}" (${targetDisplay})`;
          return {
            content: [{
              type: "text" as const,
              text: `ERROR: agent memory write refused: ${reason}. A session may only append to the memory its own prompt inlined. No bytes were written.`,
            }],
            details: {
              code: "MEMORY_IDENTITY_MISMATCH",
              declaredPromptAgentId,
              targetAgentId: agentMemory.agentId,
            },
            isError: true as const,
          };
        }
        await syncAgentMemoryFile(rootDir, agentMemory);
        const targetPath = params.layer === "long-term"
          ? agentMemoryFilePath(rootDir, agentMemory.agentId)
          : agentDailyFilePath(rootDir, agentMemory.agentId);
        const targetDisplayPath = params.layer === "long-term"
          ? agentMemoryDisplayPath(agentMemory.agentId)
          : agentDailyDisplayPath(agentMemory.agentId);
        const written = `\n${content}\n`;
        if (params.layer === "long-term") {
          const ceilingRefusal = await refuseLongTermMemoryAppend({
            targetPath,
            destinationPath: agentDailyFilePath(rootDir, agentMemory.agentId, landingClock),
            // The formatter supplies the word "long-term"; passing the layer here would double it.
            scopeLabel: "agent",
            content,
            written,
            runDay,
            onLanded: () => {
              if (resolveMemoryBackend(settings).type === "qmd") {
                void refreshAgentMemoryQmdIndex(rootDir, agentMemory).catch((err) => {
                  log.warn(
                    `Agent memory QMD index refresh failed for ${agentMemory.agentId}: ${err instanceof Error ? err.message : String(err)}`,
                  );
                });
              }
            },
          });
          if (ceilingRefusal) return ceilingRefusal;
        }
        await appendFile(targetPath, written, "utf-8");
        if (resolveMemoryBackend(settings).type === "qmd") {
          void refreshAgentMemoryQmdIndex(rootDir, agentMemory).catch((err) => {
            log.warn(
              `Agent memory QMD index refresh failed for ${agentMemory.agentId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        }
        return {
          content: [{
            type: "text" as const,
            text: await memoryAppendConfirmation({
              targetPath,
              scopeLabel: `agent ${params.layer}`,
              scope: "agent",
              agentId: agentMemory.agentId,
              layer: params.layer,
              appendedBytes: Buffer.byteLength(written, "utf8"),
              targetDisplayPath,
            }),
          }],
          details: { scope, layer: params.layer },
        };
      }

      await ensureOpenClawMemoryFiles(rootDir);
      const targetPath = params.layer === "long-term" ? memoryLongTermPath(rootDir) : dailyMemoryPath(rootDir);
      const written = `\n${content}\n`;
      if (params.layer === "long-term") {
        const ceilingRefusal = await refuseLongTermMemoryAppend({
          targetPath,
          destinationPath: dailyMemoryPath(rootDir, landingClock),
          scopeLabel: "project",
          content,
          written,
          runDay,
          onLanded: () => {
            if (resolveMemoryBackend(settings).type === "qmd") {
              scheduleQmdProjectMemoryRefresh(rootDir);
            }
            // FNXC:StashMemoryIndex 2026-12-06-03:50: a rescued note is memory too — the landing file gained
            // a section, so the derived index must learn about it on the same terms as an accepted append.
            scheduleStashMemoryFileIndexRefresh(
              { rootDir, filePath: dailyMemoryPath(rootDir, landingClock), settings, secretsReader: options?.secretsReader },
              (message) => log.warn(message),
            );
          },
        });
        if (ceilingRefusal) return ceilingRefusal;
      }
      await appendFile(targetPath, written, "utf-8");
      if (resolveMemoryBackend(settings).type === "qmd") {
        scheduleQmdProjectMemoryRefresh(rootDir);
      }
      /*
      FNXC:StashMemoryIndex 2026-12-06-03:50 (step 3 wiring, the seam the flip was blocked on):
      The qmd refresh above is gated `=== "qmd"`, and nothing indexed files under a Stash backend at all — the
      cutover's real cost, measured and written down in docs/memory-backend-integration.md 8.1 before any of it
      was shipped ("files keep being written but the INDEX is abandoned"). This is the branch that ends that
      sentence for the project lane. Fire-and-forget on the same terms as `scheduleQmdProjectMemoryRefresh`:
      an index that Stash refused costs a warn line, never an append the agent was told succeeded, because the
      file is the store and it already holds the bytes.
      */
      scheduleStashMemoryFileIndexRefresh(
        { rootDir, filePath: targetPath, settings, secretsReader: options?.secretsReader },
        (message) => log.warn(message),
      );
      return {
        content: [{
          type: "text" as const,
          text: await memoryAppendConfirmation({
            targetPath,
            scopeLabel: params.layer,
            scope: "project",
            layer: params.layer,
            appendedBytes: Buffer.byteLength(written, "utf8"),
          }),
        }],
        details: { scope, layer: params.layer },
      };
    },
  };
}

export function createWebFetchTool(options?: { allowPrivateHosts?: boolean }): ToolDefinition {
  return {
    name: "fn_web_fetch",
    label: "WebFetch",
    description: "Fetch and extract readable text from a URL (lightweight HTTP fetch, no JS rendering).",
    parameters: webFetchParams,
    execute: async (_id: string, params: Static<typeof webFetchParams>) => {
      try {
        const result = await fetchWebContent(params.url, {
          timeoutMs: params.timeoutMs,
          maxBytes: params.maxBytes,
          allowPrivateHosts: options?.allowPrivateHosts ?? false,
        });
        const sections = [
          `URL: ${result.finalUrl}`,
          `Status: ${result.status}`,
          `Content-Type: ${result.contentType}`,
          params.prompt ? `Prompt: ${params.prompt}` : undefined,
          result.title ? `Title: ${result.title}` : undefined,
          "",
          result.content,
          result.truncated ? "\n[truncated to maxBytes]" : "",
        ].filter(Boolean);
        return {
          content: [{ type: "text" as const, text: sections.join("\n") }],
          details: {
            finalUrl: result.finalUrl,
            status: result.status,
            contentType: result.contentType,
            title: result.title,
            truncated: result.truncated,
            bytesRead: result.bytesRead,
            prompt: params.prompt,
          },
        };
      } catch (error) {
        if (error instanceof WebFetchError) {
          return {
            content: [{ type: "text" as const, text: `ERROR [${error.code}]: ${error.message}` }],
            details: { code: error.code, message: error.message },
            isError: true,
          };
        }
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: `ERROR [network-error]: ${message}` }],
          details: { code: "network-error", message },
          isError: true,
        };
      }
    },
  };
}

export function createMemoryTools(rootDir: string, settings?: MemoryToolSettings, options?: MemoryToolOptions): ToolDefinition[] {
  if (settings?.memoryEnabled === false) {
    return [];
  }
  const tools = [
    createMemorySearchTool(rootDir, settings, options),
    createMemoryGetTool(rootDir, settings, options),
  ];
  if (getMemoryBackendCapabilities(settings).writable) {
    tools.push(createMemoryAppendTool(rootDir, settings, options));
  }
  return tools;
}

const GOAL_LIST_HARD_LIMIT = 5;
const GOAL_LIST_SOFT_WARNING_THRESHOLD = 3;
const GOAL_SNIPPET_MAX_CHARS = 80;

type GoalAuditContext = {
  runId?: string;
  agentId?: string;
  taskId?: string;
};

type GoalListDetailsEntry = {
  id: string;
  title: string;
  status: GoalStatus;
  snippet?: string;
};

function buildGoalSnippet(description?: string): string | undefined {
  const firstLine = description?.split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").trim();
  if (!firstLine) return undefined;
  if (firstLine.length <= GOAL_SNIPPET_MAX_CHARS) return firstLine;
  return `${firstLine.slice(0, GOAL_SNIPPET_MAX_CHARS - 1).trimEnd()}…`;
}

function buildGoalListDetailsEntry(goal: { id: string; title: string; status: GoalStatus; description?: string }): GoalListDetailsEntry {
  const snippet = buildGoalSnippet(goal.description);
  return snippet
    ? { id: goal.id, title: goal.title, status: goal.status, snippet }
    : { id: goal.id, title: goal.title, status: goal.status };
}

function formatGoalListLine(goal: GoalListDetailsEntry): string {
  return `- ${goal.id} [${goal.status}] ${goal.title}${goal.snippet ? ` — ${goal.snippet}` : ""}`;
}

function resolveGoalAuditContext(
  ctx: unknown,
  runContext?: RunMutationContext,
  taskId?: string,
): GoalAuditContext {
  const candidate = typeof ctx === "object" && ctx !== null ? ctx as Record<string, unknown> : {};
  const runId = typeof candidate.runId === "string" ? candidate.runId : runContext?.runId;
  const agentId = typeof candidate.agentId === "string" ? candidate.agentId : runContext?.agentId;
  const resolvedTaskId = typeof candidate.taskId === "string" ? candidate.taskId : taskId;
  return { runId, agentId, taskId: resolvedTaskId };
}

export function createGoalListTool(
  store: TaskStore,
  options?: { runContext?: RunMutationContext; taskId?: string },
): ToolDefinition {
  return {
    name: "fn_goal_list",
    label: "List Goals",
    description: "List goals by status with active-goal warning details.",
    parameters: goalListParams,
    execute: async (_id: string, params: Static<typeof goalListParams>, _signal, _onUpdate, ctx) => {
      const goalStore = store.getGoalStore();
      const status = params.status ?? "active";
      const goals = status === "all" ? await goalStore.listGoals() : await goalStore.listGoals({ status });
      const activeCount = (await goalStore.listGoals({ status: "active" })).length;
      const softWarning = activeCount >= GOAL_LIST_SOFT_WARNING_THRESHOLD;
      const goalEntries = goals.map(buildGoalListDetailsEntry);

      emitGoalRetrievalAudit(
        store,
        resolveGoalAuditContext(ctx, options?.runContext, options?.taskId),
        {
          toolName: "fn_goal_list",
          resultCount: goals.length,
          goalIds: goals.map((goal) => goal.id),
        },
      );

      const lines: string[] = [
        `Goals (${goals.length}) [filter: ${status}]`,
        `Active: ${activeCount}/${GOAL_LIST_HARD_LIMIT}`,
      ];
      if (softWarning) {
        lines.push(`⚠  ${GOAL_LIST_SOFT_WARNING_THRESHOLD}/${GOAL_LIST_HARD_LIMIT} active goals — soft warning at ${GOAL_LIST_SOFT_WARNING_THRESHOLD}, hard cap at ${GOAL_LIST_HARD_LIMIT}`);
      }
      lines.push("");
      if (goalEntries.length === 0) {
        lines.push("No goals found.");
      } else {
        lines.push(...goalEntries.map(formatGoalListLine));
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: {
          goals: goalEntries,
          activeCount,
          softWarning,
          hardLimit: GOAL_LIST_HARD_LIMIT,
        },
      };
    },
  };
}

export function createGoalShowTool(
  store: TaskStore,
  options?: { runContext?: RunMutationContext; taskId?: string },
): ToolDefinition {
  return {
    name: "fn_goal_show",
    label: "Show Goal",
    description: "Show full details for a single goal by ID.",
    parameters: goalShowParams,
    execute: async (_id: string, params: Static<typeof goalShowParams>, _signal, _onUpdate, ctx) => {
      const goalStore = store.getGoalStore();
      const goal = await goalStore.getGoal(params.id);
      const auditContext = resolveGoalAuditContext(ctx, options?.runContext, options?.taskId);

      if (!goal) {
        emitGoalRetrievalAudit(store, auditContext, {
          toolName: "fn_goal_show",
          resultCount: 0,
          goalId: params.id,
          goalIds: [],
          notFound: true,
        });
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Goal ${params.id} not found` }],
          details: { code: "GOAL_NOT_FOUND", goalId: params.id },
        };
      }

      const lines = [
        `${goal.id}: ${goal.title}`,
        `Status: ${goal.status}`,
        `Created: ${goal.createdAt}`,
        `Updated: ${goal.updatedAt}`,
        ...(goal.description ? [`Description: ${goal.description}`] : []),
      ];

      emitGoalRetrievalAudit(store, auditContext, {
        toolName: "fn_goal_show",
        resultCount: 1,
        goalId: params.id,
        goalIds: [params.id],
      });

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: { goal },
      };
    },
  };
}

export function createGoalRetrievalTools(
  store: TaskStore,
  options?: { runContext?: RunMutationContext; taskId?: string },
): ToolDefinition[] {
  return [
    createGoalListTool(store, options),
    createGoalShowTool(store, options),
  ];
}


/*
FNXC:MissionToolParity 2026-07-29-12:00:
FN-8294 requires every engine-managed lane to use TaskStore's project-scoped MissionStore
instead of reproducing route or pi-extension persistence. Mutations deliberately remain plain
ToolDefinitions: session action/permanent-agent gates classify their names at the boundary.
*/
export const missionListParams = Type.Object({});
export const missionShowParams = Type.Object({ id: Type.String({ description: "Mission ID (e.g., M-001)" }) });
export const missionCreateParams = Type.Object({
  title: Type.String({ description: "Mission title — brief but descriptive" }),
  description: Type.Optional(Type.String({ description: "Detailed mission objectives and context" })),
  autoAdvance: Type.Optional(Type.Boolean({ description: "Automatically activate the next pending slice" })),
  baseBranch: Type.Optional(Type.String({ description: "Optional integration base branch" })),
});
export const missionUpdateParams = Type.Object({ id: Type.String(), title: Type.Optional(Type.String()), description: Type.Optional(Type.String()) });
export const missionDeleteParams = Type.Object({ id: Type.String() });
export const missionSetStatusParams = Type.Object({ id: Type.String(), status: Type.Union(fusionCore.MISSION_STATUSES.map((status) => Type.Literal(status))), reason: Type.Optional(Type.String()) });
export const missionReconcileParams = Type.Object({ id: Type.Optional(Type.String()), dryRun: Type.Optional(Type.Boolean()) });
export const milestoneAddParams = Type.Object({ missionId: Type.String(), title: Type.String(), description: Type.Optional(Type.String()) });
export const milestoneUpdateParams = Type.Object({ id: Type.String(), title: Type.Optional(Type.String()), description: Type.Optional(Type.String()), acceptanceCriteria: Type.Optional(Type.String()) });
export const milestoneDeleteParams = Type.Object({ milestoneId: Type.String(), force: Type.Optional(Type.Boolean()) });
export const sliceAddParams = Type.Object({ milestoneId: Type.String(), title: Type.String(), description: Type.Optional(Type.String()) });
export const sliceActivateParams = Type.Object({ id: Type.String() });
export const sliceDeleteParams = Type.Object({ sliceId: Type.String(), force: Type.Optional(Type.Boolean()) });
export const featureAddParams = Type.Object({ sliceId: Type.String(), title: Type.String(), description: Type.Optional(Type.String()), acceptanceCriteria: Type.Optional(Type.String()) });
export const featureUpdateParams = Type.Object({ id: Type.String(), title: Type.Optional(Type.String()), description: Type.Optional(Type.String()), acceptanceCriteria: Type.Optional(Type.String()) });
export const featureDeleteParams = Type.Object({ featureId: Type.String(), force: Type.Optional(Type.Boolean()) });
export const featureSetStatusParams = Type.Object({ id: Type.String(), status: Type.Union(fusionCore.FEATURE_STATUSES.map((status) => Type.Literal(status))), reason: Type.Optional(Type.String()) });
export const featureLinkTaskParams = Type.Object({ featureId: Type.String(), taskId: Type.String() });
export const featureRepointTaskParams = featureLinkTaskParams;
export const featureUnlinkTaskParams = Type.Object({ featureId: Type.String() });
export const featureRepairValidationParams = Type.Object({ id: Type.String(), action: Type.Union([Type.Literal("clear"), Type.Literal("re_run")]), reason: Type.Optional(Type.String()) });
export const researchFindingPromoteParams = Type.Object({
  runId: Type.String(),
  findingId: Type.String(),
  sliceId: Type.String(),
  title: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
  acceptanceCriteria: Type.Optional(Type.String()),
  triage: Type.Optional(Type.Boolean()),
  taskId: Type.Optional(Type.String()),
});

const missionToolResult = (text: string, details: Record<string, unknown>, isError = false) => ({
  content: [{ type: "text" as const, text }], details, ...(isError ? { isError: true } : {}),
});
const optionalText = (value: string | undefined) => value?.trim() || undefined;

/*
FNXC:MissionToolParity 2026-07-23-12:29:
Engine-managed agent surfaces must render hierarchy IDs and statuses because downstream mission
operations require those identifiers. Keep rich optional gate prose bounded in text while details
retains the complete MissionStore hierarchy for programmatic callers.
*/
function formatMissionHierarchy(mission: MissionWithHierarchy): string {
  const lines: string[] = [];
  const renderBoundedField = (indent: string, label: string, value: string | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed) return;
    if (trimmed.length > 240) {
      lines.push(`${indent}${label} ${trimmed.slice(0, 240)}… (truncated, ${trimmed.length} chars)`);
      return;
    }
    lines.push(`${indent}${label} ${trimmed}`);
  };

  lines.push(`${mission.id}: ${mission.title}`);
  lines.push(`Status: ${mission.status}`);
  lines.push(`Created: ${mission.createdAt}`);
  lines.push(`Updated: ${mission.updatedAt}`);
  if (mission.description) lines.push(`Description: ${mission.description}`);
  if (mission.baseBranch) lines.push(`Base branch: ${mission.baseBranch}`);
  if (mission.eventCount !== undefined) lines.push(`Events: ${mission.eventCount}`);
  lines.push("");

  lines.push("Linked Goals:");
  if ((mission.linkedGoals?.length ?? 0) === 0) {
    lines.push("No linked goals.");
  } else {
    for (const goal of mission.linkedGoals ?? []) lines.push(`- ${goal.id}: ${goal.title} (${goal.status})`);
  }
  lines.push("");

  if (mission.milestones.length === 0) {
    lines.push("No milestones yet.");
    return lines.join("\n");
  }

  lines.push("Milestones:");
  for (const milestone of mission.milestones) {
    const icon = milestone.status === "complete" ? "✓" : milestone.status === "active" ? "●" : "○";
    lines.push(`  ${icon} ${milestone.id}: ${milestone.title} (${milestone.status})`);
    renderBoundedField("    ", "AC:", milestone.acceptanceCriteria);
    if (milestone.slices.length === 0) {
      lines.push("    No slices.");
      continue;
    }

    for (const slice of milestone.slices) {
      const icon = slice.status === "complete" ? "✓" : slice.status === "active" ? "●" : "○";
      const activated = slice.activatedAt ? ` [activated: ${slice.activatedAt}]` : "";
      lines.push(`    ${icon} ${slice.id}: ${slice.title} (${slice.status})${activated}`);
      renderBoundedField("      ", "Verification:", slice.verification);
      if (slice.features.length === 0) {
        lines.push("      No features.");
        continue;
      }

      for (const feature of slice.features) {
        const icon = feature.status === "done" ? "✓" : feature.status === "in-progress" ? "▸" : feature.status === "triaged" ? "●" : "○";
        const taskLink = feature.taskId ? ` → ${feature.taskId}` : "";
        lines.push(`      ${icon} ${feature.id}: ${feature.title} (${feature.status})${taskLink}`);
        renderBoundedField("        ", "AC:", feature.acceptanceCriteria);
      }
    }
  }

  return lines.join("\n");
}

/* FNXC:MissionToolParity 2026-07-30-09:56: A supplied empty update value must remain an empty string so MissionStore can clear it, matching the pi-extension contract; only omitted values leave a field unchanged. */
const updateFields = (params: Record<string, unknown>, fields: string[]) => Object.fromEntries(
  fields.filter((field) => params[field] !== undefined).map((field) => [field, (params[field] as string).trim()]),
);

/** Create the project-scoped Mission hierarchy surface shared by engine lanes and dashboard chat. */
export interface MissionToolActorContext {
  agentId?: string;
  agentName?: string;
}

/**
 * FNXC:MissionAutonomyAudit 2026-07-23-16:10:
 * Mission tool calls may arm remediation through lifecycle changes. Preserve the
 * runtime agent identity when available; tool surfaces without one remain
 * explicitly attributable to the engine instead of the generic mission store.
 */
function missionToolActor(context: MissionToolActorContext): fusionCore.MissionTransitionActor {
  if (context.agentId) {
    return {
      type: "agent",
      id: context.agentId,
      ...(context.agentName ? { displayName: context.agentName } : {}),
      source: "engine-agent-tool",
    };
  }
  return { type: "system", id: "engine-mission-tools", displayName: "Engine mission tools", source: "engine-agent-tool" };
}

export function createMissionTools(store: TaskStore, context: MissionToolActorContext = {}): ToolDefinition[] {
  const actor = missionToolActor(context);
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const tool = (name: string, label: string, description: string, parameters: any, execute: (params: any) => Promise<ReturnType<typeof missionToolResult>>): ToolDefinition => ({
    name, label, description, parameters,
    execute: async (_id, params: any) => { try { return await execute(params); } catch (error) { const message = error instanceof Error ? error.message : String(error); return missionToolResult(`ERROR: ${message}`, { error: message }, true); } },
  });
  /* eslint-enable @typescript-eslint/no-explicit-any */
  return [
    tool("fn_mission_list", "List Missions", "List all missions with their current status.", missionListParams, async () => { const missions = await store.getMissionStore().listMissions(); return missionToolResult(missions.length ? `Missions (${missions.length})\n${missions.map((m) => `- ${m.id}: ${m.title} (${m.status})`).join("\n")}` : "No missions yet.", { missions, count: missions.length }); }),
    tool("fn_mission_show", "Show Mission", "Show a mission with its full milestone, slice, and feature hierarchy.", missionShowParams, async ({ id }) => { const mission = await store.getMissionStore().getMissionWithHierarchy(id); return mission ? missionToolResult(formatMissionHierarchy(mission), { mission }) : missionToolResult(`Mission ${id} not found`, { code: "MISSION_NOT_FOUND", missionId: id }, true); }),
    tool("fn_mission_create", "Create Mission", "Create a high-level mission.", missionCreateParams, async (p) => { const ms = store.getMissionStore(); const mission = await ms.createMission({ title: p.title.trim(), description: optionalText(p.description), baseBranch: optionalText(p.baseBranch) }); const updated = p.autoAdvance === undefined ? mission : await ms.updateMission(mission.id, { autoAdvance: p.autoAdvance }, { actor }); return missionToolResult(`Created ${updated.id}: ${updated.title}`, { mission: updated }); }),
    tool("fn_mission_update", "Update Mission", "Partially update a mission.", missionUpdateParams, async (p) => { const updates = updateFields(p, ["title", "description"]); if (!Object.keys(updates).length) return missionToolResult("No fields to update", {}, true); const mission = await store.getMissionStore().updateMission(p.id, updates, { actor }); return missionToolResult(`Updated ${mission.id}: ${mission.title}`, { mission }); }),
    tool("fn_mission_set_status", "Set Mission Status", "Set a mission lifecycle status.", missionSetStatusParams, async (p) => {
      if (!fusionCore.MISSION_STATUSES.includes(p.status)) return missionToolResult(`Invalid status. Must be one of: ${fusionCore.MISSION_STATUSES.join(", ")}`, {}, true);
      const mission = await store.getMissionStore().updateMission(p.id, { status: p.status }, { actor, reason: p.reason });
      return missionToolResult(`Set ${mission.id} status to ${mission.status}`, { mission });
    }),
    tool("fn_mission_delete", "Delete Mission", "Delete a mission and its hierarchy.", missionDeleteParams, async ({ id }) => { await store.getMissionStore().deleteMission(id); return missionToolResult(`Deleted ${id}`, { missionId: id }); }),
    tool("fn_mission_reconcile", "Reconcile Mission", "Reconcile mission state against deterministic delivery ground truth.", missionReconcileParams, async (p) => {
      const result = await reconcileMissionState({ taskStore: store, missionStore: store.getMissionStore() }, { missionId: p.id, dryRun: p.dryRun === true, source: "tool", actor });
      return missionToolResult(`Reconciled ${p.id ?? "project"}`, result as unknown as Record<string, unknown>);
    }),
    tool("fn_milestone_add", "Add Milestone", "Add a milestone to a mission.", milestoneAddParams, async (p) => { const milestone = await store.getMissionStore().addMilestone(p.missionId, { title: p.title.trim(), description: optionalText(p.description) }); return missionToolResult(`Added ${milestone.id}`, { milestone }); }),
    tool("fn_milestone_update", "Update Milestone", "Partially update a milestone.", milestoneUpdateParams, async (p) => { const updates = updateFields(p, ["title", "description", "acceptanceCriteria"]); if (!Object.keys(updates).length) return missionToolResult("No fields to update", {}, true); const milestone = await store.getMissionStore().updateMilestone(p.id, updates); return missionToolResult(`Updated ${milestone.id}`, { milestone }); }),
    tool("fn_milestone_delete", "Delete Milestone", "Delete a milestone and descendants.", milestoneDeleteParams, async (p) => { await store.getMissionStore().deleteMilestone(p.milestoneId, p.force === true); return missionToolResult(`Deleted ${p.milestoneId}`, { milestoneId: p.milestoneId }); }),
    tool("fn_slice_add", "Add Slice", "Add a slice to a milestone.", sliceAddParams, async (p) => { const slice = await store.getMissionStore().addSlice(p.milestoneId, { title: p.title.trim(), description: optionalText(p.description) }); return missionToolResult(`Added ${slice.id}`, { slice }); }),
    tool("fn_slice_activate", "Activate Slice", "Activate a pending slice.", sliceActivateParams, async ({ id }) => { const slice = await store.getMissionStore().activateSlice(id); return missionToolResult(`Activated ${slice.id}`, { slice }); }),
    tool("fn_slice_delete", "Delete Slice", "Delete a slice and descendants.", sliceDeleteParams, async (p) => { await store.getMissionStore().deleteSlice(p.sliceId, p.force === true); return missionToolResult(`Deleted ${p.sliceId}`, { sliceId: p.sliceId }); }),
    tool("fn_feature_add", "Add Feature", "Add a feature to a slice.", featureAddParams, async (p) => { const feature = await store.getMissionStore().addFeature(p.sliceId, { title: p.title.trim(), description: optionalText(p.description), acceptanceCriteria: optionalText(p.acceptanceCriteria) }); return missionToolResult(`Added ${feature.id}`, { feature }); }),
    tool("fn_feature_update", "Update Feature", "Partially update a feature.", featureUpdateParams, async (p) => { const updates = updateFields(p, ["title", "description", "acceptanceCriteria"]); if (!Object.keys(updates).length) return missionToolResult("No fields to update", {}, true); const feature = await store.getMissionStore().updateFeature(p.id, updates); return missionToolResult(`Updated ${feature.id}`, { feature }); }),
    tool("fn_feature_repair_validation", "Repair Feature Validation", "Clear a stale validation badge or re-run validation.", featureRepairValidationParams, async (p) => {
      const missionStore = store.getMissionStore();
      if (!("repairFeatureValidationState" in missionStore)) {
        return missionToolResult("Validation repair requires the PostgreSQL mission store", { code: "POSTGRES_REQUIRED" }, true);
      }
      const feature = await missionStore.getFeature(p.id);
      if (!feature) return missionToolResult(`Feature ${p.id} not found`, { code: "FEATURE_NOT_FOUND", featureId: p.id }, true);
      const eligibility = fusionCore.featureValidationRepairEligibility(feature);
      if ((p.action === "clear" && !eligibility.clear) || (p.action === "re_run" && !eligibility.reRun)) {
        return missionToolResult(`Cannot ${p.action === "clear" ? "clear" : "re-run"} validation for ${feature.id}: current loop state is ${feature.loopState ?? "idle"} and status is ${feature.status}.`, { code: "FEATURE_REPAIR_INELIGIBLE", feature }, true);
      }
      if (p.action === "re_run") {
        const repaired = await missionStore.repairFeatureValidationState(p.id, { action: p.action, actor, reason: p.reason });
        return missionToolResult(`Re-ran validation for ${p.id}`, { feature: repaired.feature, run: repaired.run });
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const currentFeature = await missionStore.getFeature(p.id);
        if (!currentFeature) return missionToolResult(`Feature ${p.id} not found`, { code: "FEATURE_NOT_FOUND", featureId: p.id }, true);
        const targets = await resolveFeatureRepairTargets(store, currentFeature);
        try {
          const repaired = await missionStore.repairFeatureValidationState(p.id, {
            action: "clear", actor, reason: p.reason, resolvedStatus: targets.status,
            resolvedLoopState: targets.resumeImplementation ? "implementing" : "idle", groundTruth: targets.groundTruth,
          });
          return missionToolResult(`Cleared validation state for ${p.id}`, { feature: repaired.feature ?? repaired });
        } catch (error) {
          if (!(error instanceof fusionCore.RepairGroundTruthStaleError) || attempt === 1) {
            if (error instanceof fusionCore.RepairGroundTruthStaleError) return missionToolResult("Linked task state changed while repairing; re-check the feature and retry.", { code: "FEATURE_REPAIR_STALE" }, true);
            throw error;
          }
        }
      }
      return missionToolResult("Linked task state changed while repairing; re-check the feature and retry.", { code: "FEATURE_REPAIR_STALE" }, true);
    }),
    /* FNXC:MissionStatusWrites 2026-08-10-12:47: Dedicated status tools preserve the linked-task guard; generic partial updates intentionally cannot bypass it. */
    tool("fn_feature_set_status", "Set Feature Status", "Set a feature lifecycle status.", featureSetStatusParams, async (p) => {
      if (!fusionCore.FEATURE_STATUSES.includes(p.status)) return missionToolResult(`Invalid status. Must be one of: ${fusionCore.FEATURE_STATUSES.join(", ")}`, {}, true);
      const missionStore = store.getMissionStore(); const feature = await missionStore.getFeature(p.id);
      if (!feature) return missionToolResult(`Feature ${p.id} not found`, { code: "FEATURE_NOT_FOUND", featureId: p.id }, true);
      if ((["triaged", "in-progress", "done", "blocked"] as const).includes(p.status) && !feature.taskId) {
        return missionToolResult(`Cannot set status to '${p.status}' without a linked task. Use the triage endpoint to create and link a task first, or link an existing task via fn_feature_link_task.`, { error: "FEATURE_TASK_REQUIRED" }, true);
      }
      const updated = await missionStore.updateFeatureStatus(p.id, p.status, { actor, reason: p.reason });
      return missionToolResult(`Set ${updated.id} status to ${updated.status}`, { feature: updated });
    }),
    tool("fn_feature_delete", "Delete Feature", "Delete a feature, respecting linked-task guards.", featureDeleteParams, async (p) => { await store.getMissionStore().deleteFeature(p.featureId, p.force ===true); return missionToolResult(`Deleted ${p.featureId}`, { featureId: p.featureId }); }),
    tool("fn_feature_link_task", "Link Feature to Task", "Link a feature to a live project-scoped task.", featureLinkTaskParams, async (p) => { const feature = await store.getMissionStore().linkFeatureToTask(p.featureId, p.taskId); return missionToolResult(`Linked ${feature.id} to ${p.taskId}`, { feature }); }),
    tool("fn_feature_repoint_task", "Re-point Feature to Task", "Atomically re-point an already-linked feature's single-valued taskId to a different live project-scoped task, correcting a mis-pinned link without the status-lossy unlink then link two-step. Same-task re-point is an idempotent no-op.", featureRepointTaskParams, async (p) => { const feature = await store.getMissionStore().repointFeatureToTask(p.featureId, p.taskId); return missionToolResult(`Re-pointed ${feature.id} to ${p.taskId}`, { feature }); }),
    tool("fn_feature_unlink_task", "Unlink Feature from Task", "Detach a feature from its linked task entirely, clearing its single-valued taskId and demoting its status to defined (for use before the documented safe duplicate-cleanup flow). Fails if the feature is not currently linked.", featureUnlinkTaskParams, async (p) => { const feature = await store.getMissionStore().unlinkFeatureFromTask(p.featureId); return missionToolResult(`Unlinked ${feature.id} from its task`, { feature }); }),
    tool("fn_research_promote_finding", "Promote Research Finding", "Promote a completed research finding into a canonical mission feature.", researchFindingPromoteParams, async (p) => {
      const missionStore = store.getMissionStore();
      if (!("addResearchFeature" in missionStore)) return missionToolResult("Research promotion requires the PostgreSQL mission store", { code: "POSTGRES_REQUIRED" }, true);
      let promoted: Awaited<ReturnType<typeof fusionCore.promoteResearchFinding>>;
      try {
        const layer = store.getAsyncLayer();
        promoted = await fusionCore.promoteResearchFinding(
          store.getResearchStore() as never,
          missionStore,
          p,
          layer
            ? fusionCore.createRecallCaptureWriter({ layer, logger: fusionCore.createLogger("research-recall-capture") })
            : fusionCore.NOOP_RECALL_CAPTURE_WRITER,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return missionToolResult(message, { code: message.includes("not completed") ? "RUN_NOT_COMPLETED" : message.includes("not found") ? "FINDING_OR_RUN_NOT_FOUND" : "PROMOTION_FAILED", runId: p.runId, findingId: p.findingId }, true);
      }
      /* FNXC:ResearchMissionBridge 2026-07-18-12:00: All agent promotion flows use the shared completed-run gate and AsyncMissionStore facade; never create a substitute task. */
      let feature = promoted.feature;
      if (p.taskId) feature = await store.getMissionStore().linkFeatureToTask(feature.id, p.taskId);
      if (p.triage) feature = await store.getMissionStore().triageFeature(feature.id);
      return missionToolResult(`${promoted.reused ? "Reused" : "Promoted"} ${promoted.findingId} as ${feature.id}`, { runId: promoted.runId, findingId: promoted.findingId, feature, sliceId: p.sliceId, citations: promoted.citations, reused: promoted.reused, taskId: feature.taskId ?? null, status: feature.status });
    }),
  ];
}

/*
FNXC:Ideation 2026-07-30-15:30:
These tools are the single agent-facing contract for bounded divergence and
atomic convergence. The store owns the shared transaction with MissionStore;
tools never recreate a Mission or persist a parallel prose handoff themselves.
*/
export const ideationStartParams = Type.Object({
  title: Type.String({ minLength: 1, description: "Short title for this bounded ideation session" }),
  prompt: Type.Optional(Type.String({ description: "Optional problem statement or framing prompt" })),
});
export const ideationDivergeParams = Type.Object({
  sessionId: Type.String({ description: "Ideation session ID" }),
  candidates: Type.Array(Type.Object({
    content: Type.String({ minLength: 1, description: "Candidate idea content" }),
    origin: Type.Union([Type.Literal("agent"), Type.Literal("human"), Type.Literal("research")]),
    sourceRef: Type.Optional(Type.String({ description: "Optional provenance reference" })),
  }), { minItems: 1, description: "One or more divergent candidates" }),
});
export const ideationShowParams = Type.Object({ id: Type.String({ description: "Ideation session ID" }) });
export const ideationConvergeParams = Type.Object({
  sessionId: Type.String({ description: "Open ideation session ID" }),
  candidateId: Type.String({ description: "Explicitly selected candidate ID" }),
  targetMissionId: Type.Optional(Type.String({ description: "Existing Mission to attach to; omit to create one" })),
  targetFeatureId: Type.Optional(Type.String({ description: "Optional Feature in the target Mission" })),
});

const ideationToolResult = (text: string, details: Record<string, unknown>, isError = false) => ({
  content: [{ type: "text" as const, text }], details, ...(isError ? { isError: true } : {}),
});

/*
FNXC:Ideation 2026-07-23-12:13:
Convergence requires a canonical candidate ID, so every shared agent-facing
ideation response that exposes candidates must render their ID and provenance
in text rather than leaving them discoverable only in structured details.
*/
const formatIdeationCandidate = (candidate: IdeationCandidate): string => [
  `- ${candidate.id} (${candidate.origin})`,
  `  Source reference: ${candidate.sourceRef ?? "none"}`,
  "  Content:",
  ...candidate.content.split("\n").map((line) => `    ${line}`),
].join("\n");

/** Create the persisted ideation surface shared by executor, triage, heartbeat, and chat. */
export function createIdeationTools(store: TaskStore): ToolDefinition[] {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const tool = (name: string, label: string, description: string, parameters: any, execute: (params: any) => Promise<ReturnType<typeof ideationToolResult>>): ToolDefinition => ({
    name, label, description, parameters,
    execute: async (_id, params: any) => {
      try { return await execute(params); }
      catch (error) { const message = error instanceof Error ? error.message : String(error); return ideationToolResult(`ERROR: ${message}`, { error: message }, true); }
    },
  });
  /* eslint-enable @typescript-eslint/no-explicit-any */
  return [
    tool("fn_ideation_list", "List Ideation Sessions", "List persisted ideation sessions.", Type.Object({}), async () => {
      const sessions = await store.getIdeationStore().listSessions();
      return ideationToolResult(sessions.length ? `Ideation sessions (${sessions.length})\n${sessions.map((session) => `- ${session.id}: ${session.title} (${session.status})`).join("\n")}` : "No ideation sessions yet.", { sessions, count: sessions.length });
    }),
    tool("fn_ideation_show", "Show Ideation Session", "Show one ideation session and its divergent candidates.", ideationShowParams, async ({ id }) => {
      const session = await store.getIdeationStore().getSessionWithCandidates(id);
      if (!session) return ideationToolResult(`Ideation session ${id} not found`, { code: "IDEATION_SESSION_NOT_FOUND", sessionId: id }, true);
      const candidates = session.candidates.length
        ? `Candidates (${session.candidates.length})\n${session.candidates.map(formatIdeationCandidate).join("\n")}`
        : "Candidates (0): no divergent candidates recorded.";
      return ideationToolResult(`${session.id}: ${session.title} (${session.status})\n${candidates}`, { session });
    }),
    tool("fn_ideation_start", "Start Ideation", "Create a bounded persisted ideation session.", ideationStartParams, async ({ title, prompt }) => {
      const session = await store.getIdeationStore().createSession({ title, prompt });
      return ideationToolResult(`Started ${session.id}: ${session.title}`, { session });
    }),
    tool("fn_ideation_diverge", "Record Divergent Candidates", "Record one or more divergent candidates with provenance.", ideationDivergeParams, async ({ sessionId, candidates }) => {
      const ideation = store.getIdeationStore();
      const created = [];
      for (const candidate of candidates) created.push(await ideation.addCandidate(sessionId, candidate));
      return ideationToolResult(`Recorded ${created.length} candidate${created.length === 1 ? "" : "s"}\n${created.map(formatIdeationCandidate).join("\n")}`, { candidates: created });
    }),
    tool("fn_ideation_converge", "Converge Ideation", "Select a candidate and atomically create or attach its canonical Mission handoff.", ideationConvergeParams, async ({ sessionId, candidateId, targetMissionId, targetFeatureId }) => {
      const session = await store.getIdeationStore().convergeSession(sessionId, candidateId, { targetMissionId, targetFeatureId });
      return ideationToolResult(`Converged ${session.id} into Mission ${session.targetMissionId}`, { session, targetMissionId: session.targetMissionId, targetFeatureId: session.targetFeatureId });
    }),
  ];
}

/**
 * Create a `fn_reflect_on_performance` tool that asks the reflection service to
 * analyze recent agent performance and return actionable insights.
 */
export function createReflectOnPerformanceTool(
  reflectionService: AgentReflectionService,
  agentId: string,
): ToolDefinition {
  return {
    name: "fn_reflect_on_performance",
    label: "Reflect on Performance",
    description:
      'Review your past task performance and generate insights for improvement. Optionally focus on a specific area like "code quality", "speed", or "testing".',
    parameters: reflectOnPerformanceParams,
    execute: async (_id: string, params: Static<typeof reflectOnPerformanceParams>) => {
      const triggerDetail = params.focus_area
        ? `Agent-initiated reflection focused on: ${params.focus_area}`
        : "Agent-initiated reflection";

      const reflection = await reflectionService.generateReflection(agentId, "manual", {
        triggerDetail,
      });

      if (!reflection) {
        return {
          content: [{ type: "text" as const, text: "No reflection data available — not enough history yet." }],
          details: {},
        };
      }

      const formattedText = [
        `Summary: ${reflection.summary}`,
        "",
        "Insights:",
        ...reflection.insights.map((insight, index) => `${index + 1}. ${insight}`),
        "",
        "Suggested Improvements:",
        ...reflection.suggestedImprovements.map((improvement, index) => `${index + 1}. ${improvement}`),
      ].join("\n");

      return {
        content: [{ type: "text" as const, text: formattedText }],
        details: {},
      };
    },
  };
}

/**
 * Create a `fn_list_agents` tool that lists all available agents.
 *
 * @param agentStore - AgentStore for agent discovery
 * @returns ToolDefinition for the `fn_list_agents` tool
 */
function formatScore(score: number | null | undefined): string {
  if (typeof score !== "number" || !Number.isFinite(score)) return "n/a";
  return score.toFixed(2);
}

function buildPreview(value: string, limit = 100): string {
  const trimmed = value.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed;
}

export function createReadEvaluationsTool(
  agentStore: AgentStore,
  reflectionStore: ReflectionStore | undefined,
  agentId: string,
): ToolDefinition {
  return {
    name: "fn_read_evaluations",
    label: "Read Evaluations",
    description: "Read your ratings, recent feedback, and reflection history to support self-improvement.",
    parameters: readEvaluationsParams,
    execute: async (_id: string, _params: Static<typeof readEvaluationsParams>) => {
      const [summary, ratings] = await Promise.all([
        agentStore.getRatingSummary(agentId),
        agentStore.getRatings(agentId, { limit: 10 }),
      ]);

      const latestReflection = reflectionStore
        ? await reflectionStore.getLatestReflection(agentId)
        : null;
      const reflections = reflectionStore
        ? await reflectionStore.getReflections(agentId, 5)
        : [];

      const hasRatings = ratings.length > 0 || summary.totalRatings > 0;
      const hasReflections = Boolean(latestReflection) || reflections.length > 0;

      if (!hasRatings && !hasReflections) {
        return {
          content: [{ type: "text" as const, text: "No evaluation data available yet." }],
          details: {},
        };
      }

      const lines: string[] = [
        "Evaluation Summary",
        `- Average score: ${formatScore(summary.averageScore)}`,
        `- Trend: ${summary.trend}`,
        `- Total ratings: ${summary.totalRatings}`,
      ];

      const categoryEntries = Object.entries(summary.categoryAverages ?? {});
      if (categoryEntries.length > 0) {
        lines.push("", "Category averages:");
        for (const [category, score] of categoryEntries) {
          lines.push(`- ${category}: ${formatScore(score)}`);
        }
      }

      const commentedRatings = ratings.filter((rating) => rating.comment?.trim());
      if (commentedRatings.length > 0) {
        lines.push("", "Recent rating comments:");
        for (const rating of commentedRatings.slice(0, 5)) {
          lines.push(`- [${rating.score}/5] ${rating.comment!.trim()}`);
        }
      }

      if (latestReflection) {
        lines.push("", "Latest reflection:", `- Summary: ${latestReflection.summary}`);
        if (latestReflection.insights.length > 0) {
          lines.push("- Insights:");
          latestReflection.insights.forEach((insight) => lines.push(`  - ${insight}`));
        }
        if (latestReflection.suggestedImprovements.length > 0) {
          lines.push("- Suggested improvements:");
          latestReflection.suggestedImprovements.forEach((item) => lines.push(`  - ${item}`));
        }
      }

      if (reflections.length > 0) {
        lines.push("", "Recent reflection history:");
        for (const reflection of reflections.slice(0, 5)) {
          lines.push(`- ${reflection.timestamp}: ${reflection.summary}`);
        }
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: {},
      };
    },
  };
}

export function createUpdateIdentityTool(agentStore: AgentStore, agentId: string): ToolDefinition {
  return {
    name: "fn_update_identity",
    label: "Update Identity",
    description: "Update your own soul, instructionsText, or memory fields based on evaluation feedback.",
    parameters: updateIdentityParams,
    execute: async (_id: string, params: Static<typeof updateIdentityParams>) => {
      const updates: AgentUpdateInput = {};

      if (params.soul !== undefined) {
        const soul = params.soul.trim();
        if (soul.length > MAX_SOUL_LENGTH) {
          return {
            content: [{ type: "text" as const, text: `ERROR: soul exceeds ${MAX_SOUL_LENGTH} character limit` }],
            details: {},
          };
        }
        updates.soul = soul;
      }

      if (params.instructionsText !== undefined) {
        const instructionsText = params.instructionsText.trim();
        if (instructionsText.length > MAX_INSTRUCTIONS_TEXT_LENGTH) {
          return {
            content: [{ type: "text" as const, text: `ERROR: instructionsText exceeds ${MAX_INSTRUCTIONS_TEXT_LENGTH} character limit` }],
            details: {},
          };
        }
        updates.instructionsText = instructionsText;
      }

      if (params.memory !== undefined) {
        const memory = params.memory.trim();
        if (memory.length > MAX_MEMORY_LENGTH) {
          return {
            content: [{ type: "text" as const, text: `ERROR: memory exceeds ${MAX_MEMORY_LENGTH} character limit` }],
            details: {},
          };
        }
        updates.memory = memory;
      }

      if (Object.keys(updates).length === 0) {
        return {
          content: [{ type: "text" as const, text: "ERROR: Provide at least one field to update" }],
          details: {},
        };
      }

      // FNXC:AgentConfigActorAttribution 2026-12-13-19:57 (RUFU-1116):
      // Identity self-edits are agent-tool mutations; the acting agent is the bound agent itself.
      await agentStore.updateAgent(agentId, updates, agentConfigActorForAgentTool(agentId));

      const confirmations = Object.entries(updates).map(([key, value]) => `- ${key}: ${buildPreview(String(value))}`);
      return {
        content: [{
          type: "text" as const,
          text: `Updated identity fields:\n${confirmations.join("\n")}`,
        }],
        details: { updatedFields: Object.keys(updates) },
      };
    },
  };
}

export function createListAgentsTool(agentStore: AgentStore, taskStore?: AgentApprovalCountStore): ToolDefinition {
  return {
    name: "fn_list_agents",
    label: "List Agents",
    description:
      "List all available agents in the system. Shows each agent's name, role, state, " +
      "personality (soul), and current assignment. Use this to discover which agents exist " +
      "and what they specialize in before delegating work.",
    parameters: listAgentsParams,
    execute: async (_id: string, params: Static<typeof listAgentsParams>) => {
      const filter: { role?: AgentCapability; state?: AgentState; includeEphemeral?: boolean } = {};
      if (params.role) filter.role = params.role as AgentCapability;
      if (params.state) filter.state = params.state as AgentState;
      if (params.includeEphemeral !== undefined) filter.includeEphemeral = params.includeEphemeral;

      let agents: Agent[];
      try {
        agents = await agentStore.listAgents(filter);
      } catch (error) {
        /*
        A roster the store refused to answer is not an empty roster: an uncaught throw here reached the
        agent as the whole SELECT statement plus a bare SQLSTATE and no reason (STAS-335, live 42P01).
        The result says which read failed and names table + SQLSTATE, so the card log alone is diagnosable.
        */
        return storeErrorResult("the agent list", error);
      }

      if (agents.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No agents found matching the specified filters." }],
          details: {},
        };
      }

      /*
      FNXC:AgentStallDiagnostics 2026-11-19-06:23 (RUFU-247):
      This roster used to print `State: paused` and stop there — no `Pause Reason`, no `Last Error` — so
      an agent whose lane had stalled read exactly like one that was merely idle, from inside the very
      session that might have been waiting on it. The lines now come from the shared core projection the
      CLI verbs and the Pi tools use, including the `unknown` code for a lane that recorded no reason.
      Approvals are one batched read for the whole roster (never one per agent) and optional: a caller
      without a TaskStore gets the same zero answer the projection gives everywhere else. `details` is
      deliberately the raw roster, so a structured consumer of this tool sees no shape change.
      */
      const agentsWithApprovals = await withAgentPendingApprovalCounts(
        agents,
        taskStore ?? { getAsyncLayer: () => null },
      );
      const lines = await Promise.all(agentsWithApprovals.map(async (agent) => {
        const parts: string[] = [
          `ID: ${agent.id}`,
          `Name: ${agent.name}`,
          `Role: ${agent.role}`,
          `State: ${agent.state}`,
        ];

        if (agent.title) parts.push(`Title: ${agent.title}`);
        parts.push(...formatAgentDiagnosticLines(agent, { compact: true }));
        parts.push(`Pending Approvals: ${agent.pendingApprovalCount}`);
        if (agent.soul) parts.push(`Soul: ${agent.soul.slice(0, 200)}`);
        if (agent.instructionsText) {
          const snippet = agent.instructionsText.slice(0, 100);
          parts.push(`Custom Instructions: ${snippet}${agent.instructionsText.length > 100 ? "…" : ""}`);
        }
        if (agent.taskId) {
          /*
          FNXC:AgentTaskStateDrift 2026-06-27-16:05:
          Show the linked task column in fn_list_agents so parked triage/todo ownership is not mistaken for an in-progress execution mismatch.
          */
          const linkedTask = await agentStore.resolveCurrentTaskLink(agent.taskId);
          parts.push(formatCurrentTaskLine(agent.taskId, linkedTask));
        }

        return parts.join("\n");
      }));

      return {
        content: [{ type: "text" as const, text: `Available agents:\n\n${lines.join("\n\n")}` }],
        details: { agents },
      };
    },
  };
}

/**
 * Create a `fn_delegate_task` tool that creates and assigns a task to a specific agent.
 *
 * @param agentStore - AgentStore for agent lookup
 * @param taskStore - TaskStore for task creation
 * @returns ToolDefinition for the `fn_delegate_task` tool
 */
export function createGetAgentConfigTool(agentStore: AgentStore, callingAgentId: string): ToolDefinition {
  return {
    name: "fn_get_agent_config",
    label: "Get Agent Config",
    description: "Read full configuration for one of your direct-report agents.",
    parameters: getAgentConfigParams,
    execute: async (_id: string, params: Static<typeof getAgentConfigParams>) => {
      const target = await agentStore.getAgent(params.agent_id);
      if (!target) {
        return {
          content: [{ type: "text" as const, text: `ERROR: Agent ${params.agent_id} not found` }],
          details: {},
        };
      }

      if (target.reportsTo !== callingAgentId) {
        return {
          content: [{ type: "text" as const, text: "ERROR: You can only read configuration of agents that report to you" }],
          details: {},
        };
      }

      const runtimeConfig = (target.runtimeConfig ?? {}) as Record<string, unknown>;
      /*
      FNXC:HeartbeatDispatchContention 2026-12-09-18:35 (RUFU-941):
      The coordinator agent reads its reports' cadence tax through this block, so the SAME numbers
      the operator surface shows ride here as plain text: the EFFECTIVE ceiling (the setting is now
      enforced at the executeHeartbeat choke point and clamped to >=1 — a raw 0 must not read as
      "unlimited"), plus sessions-in-window, overlap episodes, and terminated-run durations from the
      durable run rows (never runlog spans). A failed stats read degrades to "(unavailable)" and
      never fails the config read; "not measured" stays distinct from a measured 0.
      */
      const rawCeiling = typeof runtimeConfig.maxConcurrentRuns === "number" ? runtimeConfig.maxConcurrentRuns : undefined;
      const effectiveCeiling = Math.max(1, Math.round(rawCeiling ?? 1));
      let contentionText = "Dispatch Contention (last hour): (unavailable)";
      try {
        const stats = await agentStore.getHeartbeatRunStats(target.id);
        const sessions = stats.byStatus.active + stats.byStatus.completed + stats.byStatus.terminated + stats.byStatus.failed;
        const overlaps = stats.overlapEpisodes === null ? "not measured" : String(stats.overlapEpisodes);
        const avgMs = stats.terminatedDurations.avgMs === null ? "not measured" : String(Math.round(stats.terminatedDurations.avgMs));
        const maxMs = stats.terminatedDurations.maxMs === null ? "not measured" : String(Math.round(stats.terminatedDurations.maxMs));
        contentionText = `Dispatch Contention (last hour): sessions=${sessions}, overlaps=${overlaps}, terminatedMidSession=${stats.terminatedDurations.count}, terminatedAvgMs=${avgMs}, terminatedMaxMs=${maxMs}`;
      } catch {
        // Stats are diagnostic only: the config read must not fail because of them.
      }
      /*
      FNXC:AgentLaneState 2026-11-28-06:29 (RUFU-1224):
      This read answered the lane question by transcribing `target.state` and nothing else, while
      `fn_list_agents` on the SAME identity pushed the shared projection and so also printed the pause
      reason. Measured on `agent-bfca6568`: the roster said `paused` with `Pause Reason:
      error-retry-exhausted`, and this tool, asked about that same agent one call later, printed a bare
      `State:` word. Two surfaces, one identity, two answers, and no third place in the code that had
      decided which one was true - an agent trying to find out why its own queue was not moving could not
      get a single answer out of the tools it was given.

      The repair is not to copy the roster's wording here. It is to stop composing a state answer locally
      at all: the projection lines come from the same core function the roster, the CLI verbs, and the Pi
      tools call, so the lane verdict in this output is byte-identical to theirs by construction, and a
      future pause-reason code reaches every surface from the one registry entry. The raw `State:` line
      stays because this tool's subject IS configuration, but it is no longer the only state fact shown.
      */
      const lines: string[] = [
        `Agent Config: ${target.name} (${target.id})`,
        `Role: ${target.role}`,
        `State: ${target.state}`,
        // The shared lane verdict and stall facts, from the same projection `fn_list_agents` renders.
        ...formatAgentDiagnosticLines(target, { compact: false }),
        `Title: ${target.title ?? "(none)"}`,
        `Icon: ${target.icon ?? "(none)"}`,
        "",
        "Soul:",
        target.soul ?? "(none)",
        "",
        "Instructions Text:",
        target.instructionsText ?? "(none)",
        `Instructions Path: ${target.instructionsPath ?? "(none)"}`,
        `Heartbeat Procedure Path: ${target.heartbeatProcedurePath ?? "(none)"}`,
        "",
        "Runtime Config:",
        `heartbeatIntervalMs: ${String(runtimeConfig.heartbeatIntervalMs ?? "(default)")}`,
        `heartbeatTimeoutMs: ${String(runtimeConfig.heartbeatTimeoutMs ?? "(default)")}`,
        `maxConcurrentRuns: ${String(runtimeConfig.maxConcurrentRuns ?? "(default)")}`,
        `maxConcurrentRunsEffective: ${effectiveCeiling}`,
        `messageResponseMode: ${String(runtimeConfig.messageResponseMode ?? "(default)")}`,
        `budget: ${JSON.stringify(runtimeConfig.budget ?? null)}`,
        "",
        contentionText,
        "",
        "Memory:",
        target.memory ?? "(none)",
      ];

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: { agent: target },
      };
    },
  };
}

/*
FNXC:AgentProvisioningGate 2026-07-26-13:05:
Deliberate decision: only the "ceo" role is provisioning-privileged. Top-level position
(reportsTo == null) is NOT trust — any orphaned/imported/misconfigured top-level agent used
to auto-bypass resolveAgentProvisioningPolicy entirely, making the deny/require-approval
branches unreachable for it. Operator trust is expressed via
settings.agentProvisioning.trustedAgentIds/trustedRoles, not org position. Top-level
non-ceo agents now flow through the normal approval policy (default mode "trusted-only"
=> require-approval).
*/
/*
FNXC:AgentProvisioning 2026-07-26-18:20:
Provisioning privilege comes from OPERATOR CONFIGURATION only — `agentProvisioning.trustedAgentIds`
and `agentProvisioning.trustedRoles` — never from a hardcoded role name and never from org-chart
position.

Two earlier shapes were both wrong. `caller.reportsTo == null` made EVERY top-level agent privileged,
so an agent that created a manager-less agent escalated permanently. Replacing it with
`caller.role === "ceo"` swapped one implicit rule for a magic string: it silently grants a role that
any agent config can claim, while an operator who genuinely wants a privileged agent has no supported
way to say so other than naming it "ceo".

Fails CLOSED: with no resolvable settings there is no privileged caller. This governs ONLY the
org-chart escape hatch (creating/deleting agents outside your own direct reports). It is deliberately
NOT fed to `resolveAgentProvisioningPolicy` as `isPrivileged`, because that flag short-circuits the
policy before `alwaysApproveDelete` — a trusted caller should still route a delete through approval.
The policy applies the same trusted-id/trusted-role rules itself, in the right order.
*/
function isCallerPrivileged(
  caller: { id: string; role: string; reportsTo?: string | null } | null,
  settings: ProjectSettings | undefined,
): boolean {
  if (!caller) return false;
  const provisioning = settings?.agentProvisioning;
  if (!provisioning) return false;
  if ((provisioning.trustedAgentIds ?? []).includes(caller.id)) return true;
  const trustedRoles = (provisioning.trustedRoles ?? []).map((role) => role.toLowerCase());
  return Boolean(caller.role) && trustedRoles.includes(caller.role.toLowerCase());
}

export function createUpdateAgentConfigTool(agentStore: AgentStore, callingAgentId: string): ToolDefinition {
  return {
    name: "fn_update_agent_config",
    label: "Update Agent Config",
    description: "Update configuration for one of your direct-report agents.",
    parameters: updateAgentConfigParams,
    execute: async (_id: string, params: Static<typeof updateAgentConfigParams>) => {
      const target = await agentStore.getAgent(params.agent_id);
      if (!target) {
        return {
          content: [{ type: "text" as const, text: `ERROR: Agent ${params.agent_id} not found` }],
          details: {},
        };
      }

      if (target.reportsTo !== callingAgentId) {
        return {
          content: [{ type: "text" as const, text: "ERROR: You can only update configuration of agents that report to you" }],
          details: {},
        };
      }

      if (isEphemeralAgent(target)) {
        return {
          content: [{ type: "text" as const, text: `ERROR: Cannot update ephemeral/runtime agent ${params.agent_id}` }],
          details: {},
        };
      }

      if (params.soul && params.soul.length > 10000) {
        return {
          content: [{ type: "text" as const, text: "ERROR: soul exceeds 10000 character limit" }],
          details: {},
        };
      }
      if (params.instructions_text && params.instructions_text.length > 50000) {
        return {
          content: [{ type: "text" as const, text: "ERROR: instructions_text exceeds 50000 character limit" }],
          details: {},
        };
      }
      if (params.instructions_path && params.instructions_path.length > 500) {
        return {
          content: [{ type: "text" as const, text: "ERROR: instructions_path exceeds 500 character limit" }],
          details: {},
        };
      }
      if (params.heartbeat_procedure_path && params.heartbeat_procedure_path.length > 500) {
        return {
          content: [{ type: "text" as const, text: "ERROR: heartbeat_procedure_path exceeds 500 character limit" }],
          details: {},
        };
      }

      const hasRuntimeConfigUpdates = [
        params.heartbeat_interval_ms,
        params.heartbeat_timeout_ms,
        params.max_concurrent_runs,
        params.message_response_mode,
      ].some((value) => value !== undefined);

      const updateInput: AgentUpdateInput = {};
      if (params.soul !== undefined) updateInput.soul = params.soul;
      if (params.instructions_text !== undefined) updateInput.instructionsText = params.instructions_text;
      if (params.instructions_path !== undefined) updateInput.instructionsPath = params.instructions_path;
      if (params.heartbeat_procedure_path !== undefined) updateInput.heartbeatProcedurePath = params.heartbeat_procedure_path;
      if (hasRuntimeConfigUpdates) {
        updateInput.runtimeConfig = {
          ...((target.runtimeConfig ?? {}) as Record<string, unknown>),
          ...(params.heartbeat_interval_ms !== undefined ? { heartbeatIntervalMs: params.heartbeat_interval_ms } : {}),
          ...(params.heartbeat_timeout_ms !== undefined ? { heartbeatTimeoutMs: params.heartbeat_timeout_ms } : {}),
          ...(params.max_concurrent_runs !== undefined ? { maxConcurrentRuns: params.max_concurrent_runs } : {}),
          ...(params.message_response_mode !== undefined ? { messageResponseMode: params.message_response_mode } : {}),
        };
      }

      if (Object.keys(updateInput).length === 0) {
        return {
          content: [{ type: "text" as const, text: "ERROR: Provide at least one field to update" }],
          details: {},
        };
      }

      // FNXC:AgentConfigActorAttribution 2026-12-13-19:57 (RUFU-1116):
      // The acting id is the calling manager, which may differ from the subject agent_id (a
      // manager editing a report must not read as the report editing itself).
      const updated = await agentStore.updateAgent(params.agent_id, updateInput, agentConfigActorForAgentTool(callingAgentId));
      const updatedRuntimeConfig = (updated.runtimeConfig ?? {}) as Record<string, unknown>;
      return {
        content: [{
          type: "text" as const,
          text: `Updated ${updated.name} (${updated.id})\n` +
            `heartbeatIntervalMs: ${String(updatedRuntimeConfig.heartbeatIntervalMs ?? "(default)")}\n` +
            `heartbeatTimeoutMs: ${String(updatedRuntimeConfig.heartbeatTimeoutMs ?? "(default)")}\n` +
            `maxConcurrentRuns: ${String(updatedRuntimeConfig.maxConcurrentRuns ?? "(default)")}\n` +
            `messageResponseMode: ${String(updatedRuntimeConfig.messageResponseMode ?? "(default)")}`,
        }],
        details: { agent: updated },
      };
    },
  };
}

/**
 * Create a `fn_delegate_task` tool that creates and assigns a task to a specific agent.
 *
 * @param agentStore - AgentStore for agent lookup
 * @param taskStore - TaskStore for task creation
 * @returns ToolDefinition for the `fn_delegate_task` tool
 */
export type AgentProvisioningToolOptions = {
  hireApprovalEnabled?: boolean;
  approvalRequestStore?: ApprovalRequestStore;
  settingsProvider?: () => Promise<ProjectSettings | undefined>;
  runAuditor?: RunAuditor;
};

export function createAgentCreateTool(
  agentStore: AgentStore,
  callingAgentId: string,
  options?: AgentProvisioningToolOptions,
): ToolDefinition {
  return {
    name: "fn_agent_create",
    label: "Create Agent",
    description: "Create a new non-ephemeral direct-report agent.",
    parameters: createAgentParams,
    execute: async (_id: string, params: Static<typeof createAgentParams>) => {
      const caller = await agentStore.getAgent(callingAgentId);
      // FNXC:AgentProvisioning 2026-07-26-18:20: settings resolve BEFORE the org-chart check because privilege is now operator-configured rather than role-derived.
      const settings = await options?.settingsProvider?.();
      const privileged = isCallerPrivileged(caller, settings);
      const reportsTo = params.reportsTo ?? callingAgentId;

      if (!privileged && reportsTo !== callingAgentId) {
        return {
          content: [{ type: "text" as const, text: "ERROR: You can only create agents that report to you" }],
          details: {},
        };
      }

      /*
      FNXC:AgentProvisioningGate 2026-07-26-13:10:
      Never synthesize approvalMode "never" when the factory receives no options. All three
      production call sites (heartbeat idle + task lanes, executor lane) previously passed no
      options, so the synthesized "never" disabled the provisioning gate everywhere outside
      tests. With no settingsProvider the policy now resolves with settings undefined
      (normalizeMode default "trusted-only"); a require-approval decision with no
      approvalRequestStore fails CLOSED below — never silently allows.
      */
      // FNXC:AgentProvisioning 2026-07-26-18:20: `isPrivileged` is deliberately NOT forwarded — it short-circuits the policy ahead of `alwaysApproveDelete`. The policy re-applies trusted-id/trusted-role itself, in the correct order.
      const policy = resolveAgentProvisioningPolicy({
        tool: "fn_agent_create",
        caller: caller ? { id: caller.id, role: caller.role } : undefined,
        settings,
      });
      await options?.runAuditor?.database({ type: "agent:create:requested", target: callingAgentId, metadata: { policy } });

      if (policy.decision === "require-approval") {
        if (!options?.approvalRequestStore) {
          await options?.runAuditor?.database({ type: "agent:create:denied", target: callingAgentId, metadata: { policy, reason: "approval-store-missing" } });
          return {
            content: [{ type: "text" as const, text: `DENIED: agent provisioning requires approval but approval storage is unavailable (${policy.matchedRule})` }],
            details: { outcome: "denied", matchedRule: policy.matchedRule, effectiveMode: policy.effectiveMode },
          };
        }

        const approvalDedupeKey = computeApprovalDedupeKey({
          agentId: callingAgentId,
          toolName: "fn_agent_create",
          category: "agent_provisioning",
          resourceType: "agent",
          resourceId: reportsTo,
          operation: `create:${params.name}:${params.role}:${reportsTo}`,
        });

        const request = await options.approvalRequestStore.create({
          requester: { actorId: callingAgentId, actorType: "agent", actorName: caller?.name ?? callingAgentId },
          targetAction: {
            category: "agent_provisioning",
            action: "create",
            summary: `Create agent ${params.name} (${params.role})`,
            resourceType: "agent",
            resourceId: "",
            context: { tool: "fn_agent_create", params, approvalDedupeKey },
          },
        });

        return {
          content: [{ type: "text" as const, text: `Approval required to create agent ${params.name}. Request ${request.id} created.` }],
          details: { outcome: "pending_approval", approvalRequestId: request.id, matchedRule: policy.matchedRule, effectiveMode: policy.effectiveMode },
        };
      }

      if (policy.decision === "deny") {
        await options?.runAuditor?.database({ type: "agent:create:denied", target: callingAgentId, metadata: { policy } });
        return {
          content: [{ type: "text" as const, text: `DENIED: agent provisioning blocked by policy (${policy.matchedRule})` }],
          details: { outcome: "denied", matchedRule: policy.matchedRule, effectiveMode: policy.effectiveMode },
        };
      }

      const runtimeConfig: Record<string, unknown> = {
        ...(params.heartbeat_interval_ms !== undefined ? { heartbeatIntervalMs: params.heartbeat_interval_ms } : {}),
        ...(params.heartbeat_timeout_ms !== undefined ? { heartbeatTimeoutMs: params.heartbeat_timeout_ms } : {}),
        ...(params.max_concurrent_runs !== undefined ? { maxConcurrentRuns: params.max_concurrent_runs } : {}),
        ...(params.message_response_mode !== undefined ? { messageResponseMode: params.message_response_mode } : {}),
      };

      const created = await agentStore.createAgent({
        name: params.name,
        role: params.role,
        ...(params.soul !== undefined ? { soul: params.soul } : {}),
        ...(params.instructions_text !== undefined ? { instructionsText: params.instructions_text } : {}),
        ...(params.instructions_path !== undefined ? { instructionsPath: params.instructions_path } : {}),
        reportsTo,
        ...(Object.keys(runtimeConfig).length > 0 ? { runtimeConfig } : {}),
      });

      if (options?.hireApprovalEnabled) {
        await agentStore.updateAgentState(created.id, "paused");
        await agentStore.updateAgent(created.id, {
          metadata: { ...(created.metadata ?? {}), pendingApproval: true },
        }, agentConfigActorForAgentTool(callingAgentId));
      }

      await options?.runAuditor?.database({ type: "agent:create:approved", target: created.id, metadata: { policy, autoApproved: true } });
      return {
        content: [{ type: "text" as const, text: `Created agent ${created.name} (${created.id})${options?.hireApprovalEnabled ? " in pending_approval" : ""}` }],
        details: { outcome: "created", matchedRule: policy.matchedRule, effectiveMode: policy.effectiveMode, agent: created, agentId: created.id, pendingApproval: options?.hireApprovalEnabled === true },
      };
    },
  };
}

export function createAgentDeleteTool(
  agentStore: AgentStore,
  callingAgentId: string,
  options?: AgentProvisioningToolOptions,
): ToolDefinition {
  return {
    name: "fn_agent_delete",
    label: "Delete Agent",
    description: "Delete one of your direct-report non-ephemeral agents.",
    parameters: deleteAgentParams,
    execute: async (_id: string, params: Static<typeof deleteAgentParams>) => {
      const caller = await agentStore.getAgent(callingAgentId);
      const target = await agentStore.getAgent(params.agent_id);
      if (!target) {
        return {
          content: [{ type: "text" as const, text: `ERROR: Agent ${params.agent_id} not found` }],
          details: { outcome: "denied", matchedRule: "missing-target", effectiveMode: "trusted-only", agentId: params.agent_id },
        };
      }

      // FNXC:AgentProvisioning 2026-07-26-18:20: operator-configured privilege; see isCallerPrivileged.
      const deleteSettings = await options?.settingsProvider?.();
      const privileged = isCallerPrivileged(caller, deleteSettings);
      if (!privileged && target.reportsTo !== callingAgentId) {
        return {
          content: [{ type: "text" as const, text: "ERROR: You can only delete agents that report to you" }],
          details: {},
        };
      }

      if (isEphemeralAgent(target)) {
        return { content: [{ type: "text" as const, text: `ERROR: Cannot delete ephemeral/runtime agent ${params.agent_id}` }], details: {} };
      }

      /*
      FNXC:AgentProvisioningGate 2026-07-26-13:10:
      Same fail-closed contract as fn_agent_create: no synthesized "never" mode when options
      are absent; settings undefined resolves to the "trusted-only" default and a
      require-approval decision with no approvalRequestStore is DENIED below.
      */
      // FNXC:AgentProvisioning 2026-07-26-18:20: reuse the already-resolved settings; `isPrivileged` is not forwarded so `alwaysApproveDelete` still applies to trusted callers.
      const settings = deleteSettings;
      const policy = resolveAgentProvisioningPolicy({
        tool: "fn_agent_delete",
        caller: caller ? { id: caller.id, role: caller.role } : undefined,
        settings,
      });
      await options?.runAuditor?.database({ type: "agent:delete:requested", target: target.id, metadata: { policy } });

      if (policy.decision === "require-approval") {
        if (!options?.approvalRequestStore) {
          await options?.runAuditor?.database({ type: "agent:delete:denied", target: target.id, metadata: { policy, reason: "approval-store-missing" } });
          return {
            content: [{ type: "text" as const, text: `DENIED: agent delete requires approval but approval storage is unavailable (${policy.matchedRule})` }],
            details: { outcome: "denied", matchedRule: policy.matchedRule, effectiveMode: policy.effectiveMode, agentId: target.id },
          };
        }

        const approvalDedupeKey = computeApprovalDedupeKey({
          agentId: callingAgentId,
          toolName: "fn_agent_delete",
          category: "agent_provisioning",
          resourceType: "agent",
          resourceId: target.id,
          operation: `delete:${target.id}:${params.force === true ? "force" : "normal"}:${params.reassign_to ?? ""}`,
        });

        const request = await options.approvalRequestStore.create({
          requester: { actorId: callingAgentId, actorType: "agent", actorName: caller?.name ?? callingAgentId },
          targetAction: {
            category: "agent_provisioning",
            action: "delete",
            summary: `Delete agent ${target.name} (${target.id})`,
            resourceType: "agent",
            resourceId: target.id,
            context: { tool: "fn_agent_delete", params, approvalDedupeKey },
          },
        });

        return {
          content: [{ type: "text" as const, text: `Approval required to delete agent ${target.name}. Request ${request.id} created.` }],
          details: { outcome: "pending_approval", approvalRequestId: request.id, matchedRule: policy.matchedRule, effectiveMode: policy.effectiveMode, agentId: target.id },
        };
      }

      if (policy.decision === "deny") {
        await options?.runAuditor?.database({ type: "agent:delete:denied", target: target.id, metadata: { policy } });
        return {
          content: [{ type: "text" as const, text: `DENIED: agent delete blocked by policy (${policy.matchedRule})` }],
          details: { outcome: "denied", matchedRule: policy.matchedRule, effectiveMode: policy.effectiveMode, agentId: target.id },
        };
      }

      try {
        await agentStore.deleteAgent(params.agent_id, { force: params.force === true, reassignTo: params.reassign_to });
      } catch (error) {
        return storeErrorResult("agent deletion", error);
      }

      await options?.runAuditor?.database({ type: "agent:delete:approved", target: target.id, metadata: { policy, autoApproved: true } });
      return {
        content: [{ type: "text" as const, text: `Deleted agent ${target.name} (${target.id})` }],
        details: { outcome: "deleted", matchedRule: policy.matchedRule, effectiveMode: policy.effectiveMode, agentId: target.id },
      };
    },
  };
}

export async function executeApprovedAgentProvisioning(
  approvalRequest: { id: string; status: string; targetAction: { resourceId: string } } & Parameters<typeof extractAgentProvisioningRequest>[0],
  deps: { agentStore: AgentStore },
): Promise<{ deletedId: string } | Awaited<ReturnType<AgentStore["createAgent"]>>> {
  if (approvalRequest.status !== "approved") {
    throw new Error(`Approval request ${approvalRequest.id} must be approved before provisioning execution`);
  }

  const { tool, params } = extractAgentProvisioningRequest(approvalRequest);
  if (tool === "fn_agent_create") {
    const runtimeConfig: Record<string, unknown> = {
      ...(typeof params.heartbeat_interval_ms === "number" ? { heartbeatIntervalMs: params.heartbeat_interval_ms } : {}),
      ...(typeof params.heartbeat_timeout_ms === "number" ? { heartbeatTimeoutMs: params.heartbeat_timeout_ms } : {}),
      ...(typeof params.max_concurrent_runs === "number" ? { maxConcurrentRuns: params.max_concurrent_runs } : {}),
      ...(typeof params.message_response_mode === "string" ? { messageResponseMode: params.message_response_mode } : {}),
    };

    return deps.agentStore.createAgent({
      name: String(params.name),
      role: String(params.role) as never,
      ...(typeof params.soul === "string" ? { soul: params.soul } : {}),
      ...(typeof params.instructions_text === "string" ? { instructionsText: params.instructions_text } : {}),
      ...(typeof params.instructions_path === "string" ? { instructionsPath: params.instructions_path } : {}),
      reportsTo: typeof params.reportsTo === "string" ? params.reportsTo : undefined,
      ...(Object.keys(runtimeConfig).length > 0 ? { runtimeConfig } : {}),
    });
  }

  await deps.agentStore.deleteAgent(approvalRequest.targetAction.resourceId, {
    force: params.force === true,
    reassignTo: typeof params.reassign_to === "string" ? params.reassign_to : undefined,
  });
  return { deletedId: approvalRequest.targetAction.resourceId };
}

export function createDelegateTaskTool(
  agentStore: AgentStore,
  taskStore: TaskStore,
  options?: AgentTaskCreationOptions,
): ToolDefinition {
  return {
    name: "fn_delegate_task",
    label: "Delegate Task",
    description:
      "Create a new task and assign it to a specific agent for execution. The task goes to the " +
      "selected workflow's ready lane and will be picked up by the target agent on their next heartbeat cycle. " +
      "Use fn_list_agents first to find available agents and their capabilities. " +
      "Optionally pass workflow_id to select a workflow at creation time; use " +
      "fn_workflow_list to discover valid IDs. " +
      "Pass title to name the delegated card in your own words; omitted, the label is derived from " +
      "the first sentence of the description.",
    parameters: delegateTaskParams,
    execute: async (_id: string, params: Static<typeof delegateTaskParams>) => {
      /*
      FNXC:EphemeralAgentTaskCreation 2026-07-26-07:40:
      Caller-side policy gate, mirroring fn_task_create. The target-agent check below is a
      routing rule, not an authorization one — it never asked whether the CALLER may create
      work at all. Fail open only on a settings read error so a store hiccup cannot strand
      delegation for permanent agents.
      */
      if (options?.callerIsEphemeral) {
        const settings = typeof (taskStore as { getSettings?: unknown }).getSettings === "function"
          ? await taskStore.getSettings().catch(() => ({} as Settings))
          : ({} as Settings);
        if (!isAgentDelegateTaskToolAvailable(settings as Settings, true)) {
          const policy = fusionCore.resolveEphemeralTaskCreationPolicy(settings as Settings);
          const message = policy === "deny"
            ? "Ephemeral task-worker agents are not allowed to create tasks (ephemeral agent task creation is denied for this project), and delegation creates a task."
            : "Ephemeral task-worker agents must route new work through fn_task_create for operator validation; delegation cannot bypass that review.";
          return {
            content: [{ type: "text" as const, text: `ERROR: ${message}` }],
            details: { error: message, rule: "ephemeral-agents-cannot-create-tasks", policy },
            isError: true,
          };
        }
      }
      // Validate target agent exists
      const agent = await agentStore.getAgent(params.agent_id);
      if (!agent) {
        return {
          content: [{ type: "text" as const, text: `ERROR: Agent ${params.agent_id} not found` }],
          details: {},
        };
      }

      // Validate target agent is not ephemeral
      if (isEphemeralAgent(agent)) {
        return {
          content: [{ type: "text" as const, text: `ERROR: Cannot delegate to ephemeral/runtime agent ${params.agent_id}` }],
          details: {},
        };
      }

      /*
      FNXC:AgentRouting 2026-07-12-12:20:
      Issue #2015: delegation must honor per-agent assignmentPolicy. override=true still bypasses the ROLE
      check, but an agent with assignmentPolicy "none" (liaison guarantee) can never be delegated an
      implementation task — no override exists for that.
      */
      const override = params.override === true;
      const newTaskRef = { id: "<new>", column: "todo" } as const;
      const bindVerdict = evaluateImplementationTaskBind(agent, newTaskRef, {
        explicitRouting: true,
        executorRoleOverride: override,
      });
      if (!bindVerdict.allowed) {
        return {
          content: [{ type: "text" as const, text: `ERROR: ${bindVerdict.reason}` }],
          details: {},
        };
      }

      try {
        const workflowId = params.workflow_id?.trim() || undefined;
        /*
        FNXC:MissionAdmission 2026-09-20-05:15:
        Delegation follows the same optional-lineage contract as direct creation; explicitly supplied or inherited lineage must still validate.
        */
        const lineage = await resolveApprovedMissionLineage(
          taskStore,
          params.mission_lineage,
          options?.sourceTaskId,
        );
        if (lineage && "error" in lineage) {
          return { content: [{ type: "text" as const, text: `ERROR: ${lineage.error}` }], details: { rule: "mission-lineage-required" }, isError: true };
        }
        const readyColumn = await resolveDelegationReadyColumn(taskStore, workflowId);
        const { task, wasDuplicate } = await createAgentTask(taskStore, {
          // FNXC:TaskTitleHygiene 2026-09-26-02:28 (RUFU-295): an explicit title is the caller's own words.
          // FNXC:TaskTitleCreationFloor 2026-11-25-16:35 (RUFU-864): forwarded verbatim so the shared guard can
          // refuse a blank delegation title instead of quietly naming the delegated card itself.
          ...(typeof params.title === "string" ? { title: params.title } : {}),
          description: params.description,
          dependencies: params.dependencies,
          column: readyColumn,
          assignedAgentId: params.agent_id,
          ...(workflowId ? { workflowId } : {}),
          ...(lineage ? { missionId: lineage.missionId, sliceId: lineage.sliceId } : {}),
          ...(await definedFeatureBootstrapInput(taskStore, lineage, workflowId)),
          source: {
            sourceType: "api",
            sourceParentTaskId: options?.sourceTaskId,
            sourceAgentId: options?.sourceAgentId,
            sourceMetadata: {
              ...(lineage ? { missionLineage: lineage } : {}),
              ...(override ? { executorRoleOverride: true } : {}),
            },
          },
        }, { ...options, takeOwnership: params.takeOwnership === true });

        const deps = task.dependencies.length ? ` (depends on: ${task.dependencies.join(", ")})` : "";
        const workflow = workflowId ? ` (workflow: ${workflowId})` : "";
        /*
        FNXC:AgentRouting 2026-07-29-00:00:
        FN-8207 requires delegation confirmation to reflect the canonical task's actual owner. Never promise a heartbeat pickup by the requested agent when a duplicate canonical task remains owned by someone else.
        */
        const assignedToRequestedAgent = !wasDuplicate || task.assignedAgentId === agent.id;
        const actualOwner = task.assignedAgentId ? `agent ${task.assignedAgentId}` : "no agent";
        /*
        FNXC:TaskTitleHygiene 2026-09-26-02:28 (RUFU-295): the delegation confirmation named only the ID, so a
        delegating agent could not see the label its card actually carries — an explicit `title` was invisible
        and a derived one unverifiable. The label the board renders is now echoed alongside the ID.
        */
        const label = task.title?.trim()
          || fusionCore.deriveTaskLabelFromDescription(task.description, 80);
        const action = wasDuplicate
          ? assignedToRequestedAgent
            ? `Linked existing ${task.id}: ${label} and assigned it to ${agent.name}`
            : `Linked existing ${task.id}: ${label}; it remains assigned to ${actualOwner}`
          : `Created ${task.id}: ${label}`;
        const pickup = assignedToRequestedAgent
          ? ` The task will be picked up by ${agent.name} on their next heartbeat cycle.`
          : "";
        return {
          content: [{
            type: "text" as const,
            text: `${assignedToRequestedAgent ? `Delegated to ${agent.name} (${agent.id})` : "Delegation linked"}: ${action}${deps}${workflow}.${pickup}`,
          }],
          details: { taskId: task.id, agentId: agent.id, agentName: agent.name },
        };
      } catch (err) {
        // FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): same typed refusal as `fn_task_create` above —
        // delegation is the second agent-reachable route through `createAgentTask`, and its description
        // lands on the board as the card body, so it refuses with the same `ERROR:` text and stays session-safe.
        if (err instanceof AgentTextCharsetError) {
          return {
            content: [{ type: "text" as const, text: `ERROR: ${err.rejection}` }],
            details: { field: err.field, code: "AGENT_TEXT_CHARSET" },
            isError: true,
          };
        }
        /*
        FNXC:TaskOwnershipRead 2026-12-18-22:32 (RUFU-1096 remediation B4): the duplicate-canonical
        re-bind guard refuses with the current holder named; the caller retries with
        takeOwnership: true when it intends to take over.
        */
        if (err instanceof TaskOwnershipRebindRefusedError) {
          return {
            content: [{ type: "text" as const, text: `ERROR: ${err.sentence}` }],
            details: { taskId: err.taskId, code: err.code },
            isError: true,
          };
        }
        // FNXC:TaskTitleCreationFloor 2026-11-25-16:35 (RUFU-864): same blank-title refusal as `fn_task_create`.
        if (err instanceof Error && (err as { code?: string }).code === TASK_TITLE_BLANK_CODE) {
          return {
            content: [{ type: "text" as const, text: `ERROR: ${err.message}` }],
            details: { code: TASK_TITLE_BLANK_CODE },
            isError: true,
          };
        }
        if (err instanceof Error && err.message.startsWith("Task ID already exists:")) {
          return {
            content: [{ type: "text" as const, text: `ERROR: ${err.message}` }],
            details: {},
            isError: true,
          };
        }
        throw err;
      }
    },
  };
}

/*
FNXC:AgentRouting 2026-07-29-00:00:
FN-8207 adds an engine-session reassignment tool because executor fn_task_update is lifecycle-only. Bind checks match delegation: ephemeral agents and assignmentPolicy "none" are never assignable, while override bypasses only role eligibility.
*/
export function createTaskAssignTool(
  agentStore: AgentStore,
  taskStore: TaskStore,
): ToolDefinition {
  return {
    name: "fn_task_assign",
    label: "Assign Task",
    description: "Assign an existing task to a durable agent by task ID. Use this to correct or change task ownership. Before writing, the tool derives who currently holds the card (durable assignee, checkout lease, or a live execution lane) and REFUSES a re-bind of a held card with the holder named — including when the ownership read could not answer (unknown is never an invitation to re-bind). Pass takeOwnership: true only when you intend to take over a held card.",
    parameters: taskAssignParams,
    execute: async (_id: string, params: Static<typeof taskAssignParams>) => {
      const agent = await agentStore.getAgent(params.agent_id);
      if (!agent) {
        return { content: [{ type: "text" as const, text: `ERROR: Agent ${params.agent_id} not found` }], details: {} };
      }
      if (isEphemeralAgent(agent)) {
        return { content: [{ type: "text" as const, text: `ERROR: Cannot assign to ephemeral/runtime agent ${params.agent_id}` }], details: {} };
      }

      let task: Task;
      try {
        task = await taskStore.getTask(params.task_id);
      } catch (error) {
        /*
        FNXC:StoreErrorShape 2026-09-23-06:00:
        STAS-251. This catch used to name every lookup failure "not found", so a board the agent
        simply could not reach read as a card that had vanished, and the fix agents reach for is
        to re-create it. A failed assignment against an unreachable board is an outage with a
        retry, not a missing card.
        */
        if (!isTaskNotFoundError(error)) {
          return storeErrorResult(`task ${params.task_id} could not be read before assignment`, error);
        }
        /* The task is unknown, so the assignment cannot happen — a failed write, not advice. */
        return { content: [{ type: "text" as const, text: `ERROR: Task ${params.task_id} not found` }], details: {}, isError: true };
      }

      const verdict = evaluateImplementationTaskBind(agent, task, {
        explicitRouting: true,
        executorRoleOverride: params.override === true,
      });
      if (!verdict.allowed) {
        return { content: [{ type: "text" as const, text: `ERROR: ${verdict.reason}` }], details: {} };
      }

      /*
      FNXC:TaskOwnershipRead 2026-12-18-22:32 (RUFU-1096 code-review remediation B1/B2):
      The re-bind guard, now driven by the SHARED core decision so the engine and pi guards cannot
      disagree. B1: an `unknown` answer REFUSES the re-bind unless the caller says `takeOwnership:
      true` — an unreadable ownership read is never an invitation to overwrite a live holder, and no
      store write happens on refusal. B2: BOTH durable sources are evaluated independently through
      `decideTaskOwnershipRebind` — a request from the checkout-lease holder still refuses when a
      DIFFERENT durable assignee exists, because the derivation's single holder field keeps lease
      precedence for the read answer only. The refusal sentence comes from the shared formatter and
      names every holder plus the evidence field names. `unassigned` and a re-assign of the current
      holder proceed; a planner-scratch card (branch + worktree, no execution stamp) stays bindable
      because branch/worktree presence is never holder evidence.
      */
      const ownershipEnrichment = await readTaskOwnershipEnrichment(taskStore, task.id);
      const ownershipInput = taskOwnershipInputForTask(task);
      const ownership = fusionCore.deriveTaskOwnership(ownershipInput, { enrichment: ownershipEnrichment });
      const rebindDecision = fusionCore.decideTaskOwnershipRebind(ownershipInput, ownership, agent.id);
      if (rebindDecision.refused && params.takeOwnership !== true) {
        return {
          content: [{
            type: "text" as const,
            text: `ERROR: ${fusionCore.formatTaskOwnershipRebindRefusal(params.task_id, ownershipInput, rebindDecision, agent.id)}`,
          }],
          details: {
            taskId: params.task_id,
            ownershipState: ownership.state,
            holders: rebindDecision.otherHolders,
            ...(ownership.holder ? { holder: ownership.holder } : {}),
          },
          isError: true,
        };
      }

      const assigned = await taskStore.updateTask(task.id, { assignedAgentId: agent.id });
      const ownershipAnswer = params.takeOwnership === true
        ? ` Ownership before the bind: ${fusionCore.formatTaskOwnershipToken(ownership)}.`
        : ` Ownership answer acted on: ${fusionCore.formatTaskOwnershipToken(ownership)}.`;
      /*
      FNXC:AssignedAgentLaneDown 2026-11-28-12:50 (RUFU-1224):
      The assignment succeeded, so the response says so — and then it states whether the lane that just took
      the card is capable of running it. An assign to a `paused`/`error` durable owner is a legitimate action
      (queuing work for a lane the operator is about to restart), so refusing would be wrong; returning a bare
      success is what let a card be handed to a lane whose retries were spent and read, on the board, as work
      in motion. One line from the shared projection, same words as `fn agent show` and the card chip.
      */
      const laneLine = formatAgentLaneStateLine(agent);
      return {
        content: [{
          type: "text" as const,
          text: `Assigned ${assigned.id} to ${agent.name} (${agent.id}).${ownershipAnswer}\n${laneLine}`,
        }],
        details: {
          taskId: assigned.id,
          agentId: agent.id,
          agentName: agent.name,
          ownership: { state: ownership.state, ...(ownership.holder ? { holder: ownership.holder } : {}), evidence: ownership.evidence },
          agentLane: classifyAgentLaneState(agent),
        },
      };
    },
  };
}

type AskQuestionInput = Static<typeof askQuestionParams>;

function askQuestionError(message: string) {
  return {
    content: [{ type: "text" as const, text: `ERROR: ${message}` }],
    details: {},
    isError: true,
  };
}

/**
 * FNXC:ChatAskQuestion 2026-06-17-13:08:
 * Dashboard chat agents need a provider-agnostic `fn_ask_question` tool that emits the FN-6501 structured question payload, renders through the existing chat question UI, and receives the answer through the normal next user message instead of a blocking tool response.
 *
 * Create a `fn_ask_question` tool that asks the dashboard user structured questions.
 *
 * @returns ToolDefinition for the `fn_ask_question` tool
 */
export function createAskQuestionTool(): ToolDefinition {
  return {
    name: "fn_ask_question",
    label: "Ask User Question",
    description:
      "Ask the user a structured question (single-select, multi-select, free-text, or yes/no confirm). " +
      "The question renders as an interactive card in chat. After calling this tool, end the turn and wait; " +
      "the user's answer arrives as the next message.",
    parameters: askQuestionParams,
    execute: async (_id: string, params: AskQuestionInput) => {
      if (!Array.isArray(params.questions) || params.questions.length === 0) {
        return askQuestionError("questions must contain at least one question");
      }

      for (const [index, question] of params.questions.entries()) {
        const questionText = typeof question.question === "string" ? question.question.trim() : "";
        if (!questionText) {
          return askQuestionError(`questions[${index}].question must be a non-empty string`);
        }

        const optionCount = Array.isArray(question.options)
          ? question.options.filter((option) => typeof option.label === "string" && option.label.trim().length > 0).length
          : 0;
        const requiresOptions = question.type === "single_select"
          || question.type === "multi_select"
          || question.multiSelect === true;
        if (requiresOptions && optionCount === 0) {
          return askQuestionError(`questions[${index}] select questions must include at least one option`);
        }
      }

      return {
        content: [{
          type: "text" as const,
          text: "Question presented to the user. Stop and wait for their reply on the next turn.",
        }],
        details: { questionCount: params.questions.length },
      };
    },
  };
}

/**
 * Consume one message on behalf of its recipient, writing the store's single `read` flag.
 *
 * Shared by `fn_send_message`'s reply-time acknowledgement and `fn_ack_messages` so the two writers
 * of that fact cannot disagree about what "handled" means, what counts as already consumed, or how a
 * hostile store is reported.
 *
 * @returns `acknowledged` when this call flipped the flag, `alreadyRead` when the row was already
 * consumed (idempotent repeat), `notRecipient` when the row is not this agent's unread inbox row,
 * `missing` when no such row exists, and `failed` when the store threw or rejected.
 */
async function acknowledgeMessageAsHandled(
  messageStore: MessageStore,
  agentId: string,
  messageId: string,
): Promise<AcknowledgementResult> {
  let consumed: string[];
  try {
    // Scoped at the store, not here: `markInboxAsRead` only flips a row whose `toId`/`toType` is this
    // recipient, so a caller cannot ack another participant's mail by naming its id.
    consumed = await messageStore.markInboxAsRead(agentId, "agent", [messageId]);
  } catch (error) {
    // A throwing or rejecting store is a lifecycle failure of the ACK only. Callers must keep their
    // primary result (a persisted reply, an ack of a sibling id) and report this separately.
    return { outcome: "failed", error };
  }
  if (consumed.includes(messageId)) return { outcome: "acknowledged" };
  try {
    const message = await messageStore.getMessage(messageId);
    if (!message) return { outcome: "missing" };
    if (message.read) return { outcome: "alreadyRead" };
    return { outcome: "notRecipient" };
  } catch (error) {
    return { outcome: "failed", error };
  }
}

type AcknowledgementOutcome = "acknowledged" | "alreadyRead" | "notRecipient" | "missing" | "failed";

/**
 * What `acknowledgeMessageAsHandled` decided, plus the store error behind a `failed` outcome.
 *
 * FNXC:HeartbeatMessageAck 2026-11-10-03:05 (RUFU-348):
 * The error travels because STAS-258 requires a handler that awaited a refused store write to answer in
 * the shared store-failure shape — `AgentLogger` records `tool_error` only when the result carries
 * `isError`, so an ack that swallowed the outage into prose would let a stalled message store look like
 * a successful no-op. The reply path needs only the verdict; the ack tool composes the shape.
 */
type AcknowledgementResult = { outcome: AcknowledgementOutcome; error?: unknown };

/**
 * Create a `fn_send_message` tool that sends a message to another agent or user.
 *
 * @param messageStore - MessageStore for message persistence
 * @param fromAgentId - The agent ID sending the message
 * @returns ToolDefinition for the `fn_send_message` tool
 */
export function createSendMessageTool(
  messageStore: MessageStore,
  fromAgentId: string,
  options?: { autoRecovery?: ProjectSettings["autoRecovery"]; runAudit?: RunAuditor; taskStore?: TaskStore; settings?: Settings; agentStore?: AgentStore },
): ToolDefinition {
  const deliveryHandler = new MessageDeliveryAutoRecoveryHandler({
    runAudit: options?.runAudit ?? { database: async () => {}, git: async () => {}, filesystem: async () => {}, sandbox: async () => {} },
  });

  return {
    name: "fn_send_message",
    label: "Send Message",
    description:
      "Send a message to another agent or user. The recipient will be woken if they have " +
      "`messageResponseMode: 'immediate'` configured. When replying, include `reply_to_message_id`; omit " +
      "`to_id` to reply to that message's sender only when the parent was addressed to you. Otherwise provide " +
      "the exact recipient ID and appropriate type explicitly. Use mail for structured reports and approval items; use chat for quick back-and-forth.",
    parameters: sendMessageParams,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    execute: async (_id: string, params: Static<typeof sendMessageParams>, _signal?: any, _onUpdate?: any, _ctx?: any) => {
      const content = params.content.trim();
      if (content.length === 0) {
        return {
          content: [{ type: "text" as const, text: "ERROR: Message content cannot be empty" }],
          details: {},
        };
      }
      if (content.length > 2000) {
        return {
          content: [{ type: "text" as const, text: "ERROR: Message content exceeds 2000 character limit" }],
          details: {},
        };
      }
      /*
      FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): mail lands in the operator's inbox and in the
      receiving agent's prompt, so contaminated text here propagates the same way damaged project memory did.
      Checked up front beside the existing emptiness/length validations — before the recipient resolution and
      before any message row exists — and the report body is checked in the same pass, because
      `report.sections[].body` is the larger half of what an operator actually reads.
      */
      const charsetRefusal = agentTextRefusal("content", content);
      if (charsetRefusal) return charsetRefusal;
      /*
      FNXC:AgentTextCharset 2026-11-05-00:24 (RUFU-307):
      The report fields are read defensively, NOT as `params.report.sections.flatMap(...)`: this block sits
      outside the handler's `try`, and a malformed-but-schema-typed `report` (an object with no `sections`,
      which a real caller can send — `tool-write-failure-boundary-drive.test.ts` drives exactly that payload)
      must fall through to the structural validation inside the try instead. That validation either answers
      its own `ERROR: report.sections must not be empty` or, when a field is absent entirely, the catch turns
      the throw into the shared store-failure refusal — either way the agent gets a tool result. An exception
      escaping `execute` is what this task's session-safety contract forbids.
      */
      if (params.report) {
        const reportFields: Array<[string, string | undefined]> = [["report.title", params.report.title]];
        for (const section of Array.isArray(params.report.sections) ? params.report.sections : []) {
          reportFields.push(["report.sections[].heading", section?.heading], ["report.sections[].body", section?.body]);
        }
        const reportFieldRefusal = reportFields
          .map(([field, value]) => agentTextRefusal(field, value))
          .find((refusal) => refusal !== null);
        if (reportFieldRefusal) return reportFieldRefusal;
      }

      try {
        if (params.mail_kind === "approval") {
          return { content: [{ type: "text" as const, text: "ERROR: approval mail is emitted by the engine only" }], details: {} };
        }
        if (params.mail_kind === "report" && !params.report) {
          return { content: [{ type: "text" as const, text: "ERROR: mail_kind report requires report" }], details: {} };
        }
        if (params.report) {
          if (!params.report.title.trim()) return { content: [{ type: "text" as const, text: "ERROR: report.title must be a non-empty string" }], details: {} };
          if (params.report.sections.length === 0) return { content: [{ type: "text" as const, text: "ERROR: report.sections must not be empty" }], details: {} };
          if (params.report.sections.some((section) => !section.heading.trim() || !section.body.trim())) return { content: [{ type: "text" as const, text: "ERROR: report sections require non-empty heading and body" }], details: {} };
        }
        const replyToMessageId = params.reply_to_message_id?.trim();

        if (params.reply_to_message_id !== undefined && !replyToMessageId) {
          return {
            content: [{ type: "text" as const, text: "ERROR: reply_to_message_id must be a non-empty string" }],
            details: {},
          };
        }

        /*
        FNXC:CliChatReplyRouting 2026-07-20-12:00:
        CLI mail belongs to `cli`, while dashboard mail belongs to `dashboard`.
        FN-8424 requires a reply to a message addressed to this agent to default
        to that parent's sender, preserving both mailbox identities. A foreign,
        missing, or non-agent-addressed parent must never supply routing data:
        agents may still intentionally name an explicit recipient, but cannot
        launder a recipient through another agent's reply thread.
        */
        const parent = replyToMessageId ? await messageStore.getMessage(replyToMessageId) : undefined;
        const parentWasAddressedToSender = parent != null
          && normalizeMessageParticipant(parent.toId, parent.toType).id === fromAgentId
          && parent.toType === "agent";
        if (replyToMessageId && !parentWasAddressedToSender && !params.to_id?.trim()) {
          return {
            content: [{ type: "text" as const, text: "ERROR: reply_to_message_id does not reference a message addressed to this agent; provide an explicit to_id to send intentionally" }],
            details: {},
          };
        }

        const parentRecipient = parentWasAddressedToSender && parent
          ? normalizeMessageParticipant(parent.fromId, parent.fromType)
          : undefined;
        const explicitRecipientId = params.to_id?.trim();
        const recipientId = explicitRecipientId ?? parentRecipient?.id;
        // FNXC:CliChatReplyRouting 2026-07-20-12:00: An explicit recipient that names the valid parent sender remains a reply, so it inherits that sender's participant type (notably `cli` -> user). A different explicit ID is an intentional forward and retains the legacy agent-to-agent default unless its type is stated.
        const explicitTargetsParent = explicitRecipientId != null
          && parentRecipient != null
          && normalizeMessageParticipant(explicitRecipientId, parentRecipient.type).id === parentRecipient.id;
        const recipientParticipantType = !explicitRecipientId || explicitTargetsParent
          ? parentRecipient?.type
          : undefined;
        if (!recipientId) {
          return {
            content: [{ type: "text" as const, text: "ERROR: to_id is required unless replying to a message addressed to this agent" }],
            details: {},
          };
        }

        const inferredDashboardRecipient = normalizeMessageParticipant(recipientId, "user");
        const messageType = params.type
          ?? (recipientParticipantType === "user" || inferredDashboardRecipient.id === DASHBOARD_USER_ID ? "agent-to-user" : "agent-to-agent");
        const recipientType: "user" | "agent" = messageType === "agent-to-user" ? "user" : "agent";
        const recipient = recipientType === "user"
          ? normalizeMessageParticipant(recipientId, recipientType)
          : { id: recipientId, type: recipientType };

        /*
        FNXC:AgentMessaging 2026-07-28-12:10:
        Agent-to-agent sends must reject missing recipients rather than store an unread, undeliverable message and report false delivery success. Use async getAgent instead of getCachedAgent because the synchronous cache always returns null in PostgreSQL mode. A lookup failure is validation-unavailable and must block the send; only a successful lookup may establish delivery confidence.
        */
        if (recipient.type === "agent" && options?.agentStore) {
          let resolvedRecipient: Awaited<ReturnType<AgentStore["getAgent"]>> | undefined;
          try {
            resolvedRecipient = await options.agentStore.getAgent(recipient.id);
          } catch {
            return {
              content: [{ type: "text" as const, text: `ERROR: Recipient agent '${recipient.id}' could not be validated — message not sent` }],
              details: {},
              isError: true,
            };
          }
          if (resolvedRecipient == null) {
            return {
              content: [{ type: "text" as const, text: `ERROR: Recipient agent '${recipient.id}' does not exist — message not sent` }],
              details: {},
              isError: true,
            };
          }
        }

        const result = await deliveryHandler.runWithBoundedRetry({
          run: async () => messageStore.sendMessage({
            fromId: fromAgentId,
            fromType: "agent",
            toId: recipient.id,
            toType: recipient.type,
            content,
            type: messageType,
            ...((replyToMessageId || params.mail_kind || params.report) ? {
              metadata: {
                ...(replyToMessageId ? { replyTo: { messageId: replyToMessageId } } : {}),
                ...(params.mail_kind ? { mailKind: params.mail_kind } : {}),
                ...(params.report ? { report: params.report } : {}),
              },
            } : {}),
          }),
          correlation: { kind: "direct", fromAgentId, toId: recipient.id },
        }, options?.autoRecovery ?? { mode: "deterministic-only", maxRetries: 3 }, async () => {
          const taskId = _ctx?.taskId as string | undefined;
          if (!taskId || !options?.taskStore || !options.settings) {
            return;
          }
          const task = await options.taskStore.getTask(taskId);
          if (!task) {
            return;
          }
          await recordRetry({ store: options.taskStore, settings: options.settings, task, category: "messageDelivery", role: "executor", agentId: fromAgentId });
        });

        if (result.outcome === "parked") {
          return storeWriteFailure("message delivery", result.error.message);
        }

        /*
        FNXC:HeartbeatMessageAck 2026-11-10-02:46 (RUFU-348):
        A reply IN THE THREAD of a message addressed to this agent IS the acknowledgement of that
        message, so it consumes it. Before this, "the agent handled this message" was written
        nowhere: `read` had exactly one writer on an agent lane — the heartbeat's post-run
        `markInboxAsRead` (agent-heartbeat.ts:5809) — and that writer is gated on a SUCCESSFUL run
        (kept that way on purpose by `heartbeat-executor.test.ts` "does not mark messages as read on
        failed heartbeat execution"), so a tick that answered a message and then failed re-advertised
        it forever. Measured on RUFU-344: five `fn_read_messages` rows for `msg-43f502e9` between
        22:16:34Z and 22:25:43Z on 2026-09-26, the first answered by `msg-fc1de5f0` at 22:17:05Z, and
        each re-advertisement cost a full heartbeat session.

        Decision (RUFU-348 Step 0 M5): BOTH a reply-time ack and the explicit `fn_ack_messages`
        surface, writing the SAME single `read` flag. One state, not a second lifecycle column: the
        flag already means "consumed by its recipient", every unread reader (`getInbox`, `getMailbox`,
        `getDashboardInboxCategoryCounts`) scopes it by `toId`/`toType`, and a second column would
        add a second truth for all of them to reconcile. The ack tool is still required because a
        reply is not always due (an acknowledgement-only ruling like the RUFU-281 decision is answered
        once and later ticks must not re-report it), and because the post-run sweep only consumes the
        `limit: 10` preview while `fn_read_messages` defaults to 20 rows.

        Two invariants this write must not break: it is scoped by the store's own recipient check
        (`markInboxAsRead` refuses a row whose `toId` is not this agent, so a parent addressed to a
        third party is never consumed here — the same `parentWasAddressedToSender` proof that already
        gates reply routing), and it is best-effort AFTER the send persisted, so an ack that throws
        or rejects cannot fail or duplicate a delivered message. `read` is one bit per row, so a
        recipient ack also flips the sender's `getOutbox({ read: false })` view; it does not move the
        operator's badge, which reads under `DASHBOARD_USER_ID`/`"user"`
        (register-messaging-scripts.ts:291).
        */
        const parentAck = parentWasAddressedToSender && replyToMessageId
          ? await acknowledgeMessageAsHandled(messageStore, fromAgentId, replyToMessageId)
          : null;
        const parentAcknowledgement = parentAck?.outcome ?? null;
        const acknowledgementNote = parentAcknowledgement === "acknowledged"
          ? ` Parent ${replyToMessageId} acknowledged as handled: it no longer counts as a pending message.`
          : parentAcknowledgement === "alreadyRead"
            ? ` Parent ${replyToMessageId} was already acknowledged; nothing to consume.`
            : parentAcknowledgement === "failed"
              ? ` WARNING: the reply persisted but parent ${replyToMessageId} could NOT be acknowledged as handled, so it may be re-advertised; ack it with fn_ack_messages.`
              : "";

        return {
          content: [{
            type: "text" as const,
            text: `Message sent to ${recipient.id} (ID: ${result.value.id})${acknowledgementNote}`,
          }],
          details: {
            messageId: result.value.id,
            ...(parentAcknowledgement ? { parentAcknowledgement, parentMessageId: replyToMessageId } : {}),
          },
        };
      } catch (err) {
        return storeWriteFailure("message delivery", err);
      }
    },
  };
}

/**
 * Create a `fn_read_messages` tool that reads inbox messages for an agent.
 *
 * @param messageStore - MessageStore for message retrieval
 * @param agentId - The agent ID whose inbox to read
 * @returns ToolDefinition for the `fn_read_messages` tool
 */
type ResearchToolsOptions = {
  store: TaskStore;
  rootDir: string;
  getSettings: () => Promise<Settings>;
};

function formatResearchRunDetails(run: ResearchRun) {
  const findings = run.results?.findings ?? [];
  const citations = run.results?.citations ?? [];
  return {
    runId: run.id,
    status: run.status,
    query: run.query,
    summary: run.results?.summary ?? null,
    findings,
    citations,
    sourceCount: run.sources.length,
    error: run.error ?? null,
    setup: null as null | { code: string; message: string },
  };
}

function researchUnavailable(code: string, message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    details: {
      runId: null,
      status: "unavailable",
      summary: null,
      findings: [],
      citations: [],
      error: message,
      setup: { code, message },
    },
  };
}

export function createResearchTools(options: ResearchToolsOptions): ToolDefinition[] {
  const orchestratorState: {
    orchestrator: ResearchOrchestrator | null;
    providerRegistry: ResearchProviderRegistry | null;
    inFlight: Map<string, Promise<void>>;
  } = {
    orchestrator: null,
    providerRegistry: null,
    inFlight: new Map(),
  };

  /*
  FNXC:ResearchAgentTools 2026-07-13-23:45:
  Agent research tools must use the TaskStore-selected research backend. Await the shared sync/async API so PostgreSQL supports execution, reads, cancellation, and retry instead of silently degrading to an unavailable tool surface.
  */
  const resolveResearchStore = () => options.store.getResearchStore();

  const ensureOrchestrator = async (): Promise<ResearchOrchestrator | null> => {
    const settings = await options.getSettings();
    const resolved = resolveResearchSettings(settings);
    if (!resolved.enabled) {
      return null;
    }

    if (!orchestratorState.providerRegistry) {
      orchestratorState.providerRegistry = new ResearchProviderRegistry(settings, options.rootDir);
    } else {
      orchestratorState.providerRegistry.refreshSettings(settings);
    }

    const registry = orchestratorState.providerRegistry;
    const availableProviders = registry.getAvailableProviders();
    if (availableProviders.length === 0) {
      return null;
    }

    if (!orchestratorState.orchestrator) {
      const stepRunner = new ResearchStepRunner({
        providers: availableProviders
          .map((type) => registry.getProvider(type))
          .filter((provider): provider is NonNullable<typeof provider> => Boolean(provider)),
      });
      const layer = options.store.getAsyncLayer();
      orchestratorState.orchestrator = new ResearchOrchestrator({
        store: resolveResearchStore(),
        stepRunner,
        maxConcurrentRuns: resolved.limits.maxConcurrentRuns,
        ...(layer ? { recallCaptureWriter: fusionCore.createRecallCaptureWriter({ layer, logger: fusionCore.createLogger("research-recall-capture") }) } : {}),
      });
    }

    return orchestratorState.orchestrator;
  };

  const runTool: ToolDefinition = {
    name: "fn_research_run",
    label: "Run Research",
    description: "Start a bounded research run and optionally wait for completion to get findings.",
    parameters: researchRunParams,
    execute: async (_id: string, params: Static<typeof researchRunParams>) => {
      const settings = await options.getSettings();
      const resolved = resolveResearchSettings(settings);
      if (!resolved.enabled) {
        return researchUnavailable("feature-disabled", "Research is disabled in settings. Enable researchSettings.enabled or global research defaults first.");
      }
      const orchestrator = await ensureOrchestrator();
      if (!orchestrator) {
        return researchUnavailable("provider-unavailable", "Research providers are not configured. Add provider credentials in Settings → Authentication and select a research provider.");
      }

      const registry = orchestratorState.providerRegistry;
      const availableProviderTypes = registry?.getAvailableProviders() ?? [];
      const runId = await orchestrator.createRun({
        providers: availableProviderTypes
          .filter((type) => type !== "llm-synthesis")
          .map((type) => ({ type, config: { maxResults: resolved.limits.maxSourcesPerRun, timeoutMs: resolved.limits.requestTimeoutMs } })),
        maxSources: resolved.limits.maxSourcesPerRun,
        maxSynthesisRounds: Math.max(1, settings.researchMaxSynthesisRounds ?? settings.researchGlobalMaxSynthesisRounds ?? 2),
        phaseTimeoutMs: resolved.limits.maxDurationMs,
        stepTimeoutMs: resolved.limits.requestTimeoutMs,
      });

      const runPromise = orchestrator.startRun(runId, params.query);
      const trackedRun = runPromise
        .then(() => undefined, () => undefined)
        .finally(() => orchestratorState.inFlight.delete(runId));
      orchestratorState.inFlight.set(runId, trackedRun);

      if (!params.wait_for_completion) {
        const started = await resolveResearchStore().getRun(runId);
        if (!started) {
          return {
            content: [{ type: "text" as const, text: `Started research run ${runId} for: ${params.query}` }],
            details: { runId, status: "pending", summary: null, findings: [], citations: [], sourceCount: 0, error: null, setup: null },
          };
        }
        return {
          content: [{ type: "text" as const, text: `Started research run ${runId} for: ${params.query}` }],
          details: formatResearchRunDetails(started),
        };
      }

      const maxWaitMs = Math.max(1_000, Math.min(params.max_wait_ms ?? 90_000, resolved.limits.maxDurationMs));
      const completed = await Promise.race([
        runPromise,
        new Promise<ResearchRun>((resolve) => setTimeout(() => {
          void Promise.resolve(resolveResearchStore().getRun(runId)).then((latest) => resolve(latest ?? ({
            id: runId,
            query: params.query,
            status: "running",
            sources: [],
            events: [],
            tags: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          } as ResearchRun))).catch(() => resolve({
            id: runId,
            query: params.query,
            status: "running",
            sources: [],
            events: [],
            tags: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          } as ResearchRun));
        }, maxWaitMs)),
      ]);
      const details = formatResearchRunDetails(completed);
      const text = details.status === "completed"
        ? `Research run ${runId} completed. ${details.summary ?? "No summary generated."}`
        : `Research run ${runId} is ${details.status}. Use fn_research_get for updates.`;
      return { content: [{ type: "text" as const, text }], details };
    },
  };

  const listTool: ToolDefinition = {
    name: "fn_research_list",
    label: "List Research Runs",
    description: "List recent research runs with status and summary snippets.",
    parameters: researchListParams,
    execute: async (_id: string, params: Static<typeof researchListParams>) => {
      const limit = Math.max(1, Math.min(params.limit ?? 10, 50));
      const runs = await resolveResearchStore().listRuns({
        status: params.status as ResearchRunStatus | undefined,
        limit,
      });
      const text = runs.length
        ? runs.map((run) => `- ${run.id} [${run.status}] ${run.query}`).join("\n")
        : "No research runs found.";
      return {
        content: [{ type: "text" as const, text }],
        details: { runs: runs.map((run) => formatResearchRunDetails(run)) },
      };
    },
  };

  const getTool: ToolDefinition = {
    name: "fn_research_get",
    label: "Get Research Run",
    description: "Get one research run with structured findings and citations.",
    parameters: researchGetParams,
    execute: async (_id: string, params: Static<typeof researchGetParams>) => {
      const run = await resolveResearchStore().getRun(params.id);
      if (!run) {
        return {
          content: [{ type: "text" as const, text: `Research run ${params.id} not found.` }],
          details: { runId: params.id, status: "missing", summary: null, findings: [], citations: [], error: "not found", setup: null },
        };
      }
      const details = formatResearchRunDetails(run);
      return {
        content: [{ type: "text" as const, text: `Research run ${run.id} is ${run.status}.` }],
        details,
      };
    },
  };

  const cancelTool: ToolDefinition = {
    name: "fn_research_cancel",
    label: "Cancel Research Run",
    description: "Cancel an active research run.",
    parameters: researchCancelParams,
    execute: async (_id: string, params: Static<typeof researchCancelParams>) => {
      const orchestrator = await ensureOrchestrator();
      if (!orchestrator) {
        return researchUnavailable("provider-unavailable", "Research orchestrator is unavailable because research providers are not configured.");
      }
      const cancelled = await orchestrator.cancelRun(params.id);
      const run = await resolveResearchStore().getRun(params.id);
      if (!run) {
        return {
          content: [{ type: "text" as const, text: `Research run ${params.id} not found.` }],
          details: { runId: params.id, status: "missing", summary: null, findings: [], citations: [], error: "not found", setup: null },
        };
      }
      return {
        content: [{ type: "text" as const, text: cancelled ? `Cancellation requested for ${params.id}.` : `Run ${params.id} is not active.` }],
        details: formatResearchRunDetails(run),
      };
    },
  };

  const retryTool: ToolDefinition = {
    name: "fn_research_retry",
    label: "Retry Research Run",
    description: "Create a retry from a failed or cancelled research run.",
    parameters: researchRetryParams,
    execute: async (_id: string, params: Static<typeof researchRetryParams>) => {
      const orchestrator = await ensureOrchestrator();
      if (!orchestrator) {
        return researchUnavailable("provider-unavailable", "Research orchestrator is unavailable because research providers are not configured.");
      }
      const newRunId = await orchestrator.retryRun(params.id);
      const run = await resolveResearchStore().getRun(newRunId);
      return {
        content: [{ type: "text" as const, text: `Created retry run ${newRunId} from ${params.id}.` }],
        details: run ? formatResearchRunDetails(run) : { runId: newRunId, status: "retry_waiting", summary: null, findings: [], citations: [], error: null, setup: null },
      };
    },
  };

  return [runTool, listTool, getTool, cancelTool, retryTool];
}

export function createPostRoomMessageTool(
  chatStore: ChatStore,
  fromAgentId: string,
  options?: { autoRecovery?: ProjectSettings["autoRecovery"]; runAudit?: RunAuditor; taskStore?: TaskStore; settings?: Settings },
): ToolDefinition {
  const deliveryHandler = new MessageDeliveryAutoRecoveryHandler({
    runAudit: options?.runAudit ?? { database: async () => {}, git: async () => {}, filesystem: async () => {}, sandbox: async () => {} },
  });

  return {
    name: "fn_post_room_message",
    label: "Post Room Message",
    description:
      "Post a message to a room you are a member of. Room membership is enforced before posting, " +
      "so only reply when the room content is relevant to your role or identity.",
    parameters: postRoomMessageParams,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    execute: async (_id: string, params: Static<typeof postRoomMessageParams>, _signal?: any, _onUpdate?: any, _ctx?: any) => {
      const content = params.content.trim();
      if (content.length === 0) {
        return {
          content: [{ type: "text" as const, text: "ERROR: Message content cannot be empty" }],
          details: {},
        };
      }
      if (content.length > 2000) {
        return {
          content: [{ type: "text" as const, text: "ERROR: Message content exceeds 2000 character limit" }],
          details: {},
        };
      }
      // FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): a room post is read by every member's operator
      // surface; refused before the membership read and before any room row is written.
      const charsetRefusal = agentTextRefusal("content", content);
      if (charsetRefusal) return charsetRefusal;

      const replyToMessageId = params.replyToMessageId?.trim();
      if (params.replyToMessageId !== undefined && !replyToMessageId) {
        return {
          content: [{ type: "text" as const, text: "ERROR: replyToMessageId must be a non-empty string" }],
          details: {},
        };
      }

      try {
        const isMember = (await chatStore.listRoomMembers(params.roomId)).some((member) => member.agentId === fromAgentId);
        if (!isMember) {
          return {
            content: [{ type: "text" as const, text: `ERROR: Agent ${fromAgentId} is not a member of room ${params.roomId}` }],
            details: {},
            isError: true,
          };
        }

        const result = await deliveryHandler.runWithBoundedRetry({
          run: async () => Promise.resolve(chatStore.addRoomMessage(params.roomId, {
            role: "assistant",
            senderAgentId: fromAgentId,
            content,
            mentions: params.mentions ?? [],
            ...(replyToMessageId ? { metadata: { replyToMessageId } } : {}),
          })),
          correlation: { kind: "room", fromAgentId, roomId: params.roomId },
        }, options?.autoRecovery ?? { mode: "deterministic-only", maxRetries: 3 }, async () => {
          const taskId = _ctx?.taskId as string | undefined;
          if (!taskId || !options?.taskStore || !options.settings) {
            return;
          }
          const task = await options.taskStore.getTask(taskId);
          if (!task) {
            return;
          }
          await recordRetry({ store: options.taskStore, settings: options.settings, task, category: "messageDelivery", role: "executor", agentId: fromAgentId });
        });

        if (result.outcome === "parked") {
          return storeWriteFailure("room message delivery", result.error.message);
        }

        return {
          content: [{ type: "text" as const, text: `Room message posted to ${params.roomId} (ID: ${result.value.id})` }],
          details: { messageId: result.value.id },
        };
      } catch (err) {
        return storeWriteFailure("room message delivery", err);
      }
    },
  };
}

export function createReadMessagesTool(messageStore: MessageStore, agentId: string): ToolDefinition {
  const REPLY_CONTEXT_CONTENT_MAX_CHARS = 400;

  const trimReplyContent = (value: string): string => {
    if (value.length <= REPLY_CONTEXT_CONTENT_MAX_CHARS) {
      return value;
    }
    return `${value.slice(0, REPLY_CONTEXT_CONTENT_MAX_CHARS - 1)}…`;
  };

  const resolveReplyContext = async (msg: Message): Promise<{
    parentMessageId: string;
    parentMessage: Message | null;
    missingParent: boolean;
  } | null> => {
    const metadata = msg.metadata;
    const parentMessageId = typeof metadata === "object"
      && metadata !== null
      && "replyTo" in metadata
      && typeof metadata.replyTo === "object"
      && metadata.replyTo !== null
      && "messageId" in metadata.replyTo
      && typeof metadata.replyTo.messageId === "string"
      ? metadata.replyTo.messageId
      : null;

    if (!parentMessageId) {
      return null;
    }

    const parentMessage = await messageStore.getMessage(parentMessageId);
    return {
      parentMessageId,
      parentMessage,
      missingParent: !parentMessage,
    };
  };

  return {
    name: "fn_read_messages",
    label: "Read Messages",
    description: "Read your inbox messages. Returns unread messages by default.",
    parameters: readMessagesParams,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    execute: async (_id: string, params: Static<typeof readMessagesParams>, _signal?: any, _onUpdate?: any, _ctx?: any) => {
      const unreadOnly = params.unread_only ?? true;
      const limit = params.limit ?? 20;

      try {
        const filter = {
          ...(unreadOnly ? { read: false as const } : {}),
          limit,
        };

        const messages = await messageStore.getInbox(agentId, "agent", filter);

        if (messages.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No messages" }],
            details: {},
          };
        }

        const messageEntries = await Promise.all(messages.map(async (msg: Message) => {
          const replyContext = await resolveReplyContext(msg);
          return {
            message: msg,
            replyContext,
          };
        }));

        const lines = messageEntries.map(({ message, replyContext }) => {
          /*
          FNXC:AgentTimestampFormat 2026-11-09-13:17 (RUFU-345):
          `fn_read_messages` output is an agent-facing surface: the agent quotes these stamps when it reasons
          about message age. A host-locale `toLocaleString()` value is the host timezone's wall clock, so the
          same inbox line disagreed with the agent's own ISO agent-log rows (RUFU-345, Europe/Bratislava +02:00).
          */
          const timestamp = formatAgentTimestamp(message.createdAt);
          const readStatus = message.read ? "[read] " : "[unread] ";
          /*
          FNXC:CliChatConversation 2026-07-20-12:00:
          MessageStore is intentionally the durable-agent CLI transport. Surface
          its conversation identity here so inbox rows reveal a named thread.
          */
          const conversationId = typeof message.metadata?.conversationId === "string" && message.metadata.conversationId.trim()
            ? ` [conversation: ${message.metadata.conversationId}]`
            : "";
          const baseLine = `${readStatus}[id: ${message.id}] [from: ${message.fromType}:${message.fromId}]${conversationId} ${message.content} (${timestamp})`;
          if (!replyContext) {
            return baseLine;
          }

          if (replyContext.parentMessage) {
            const parent = replyContext.parentMessage;
            return `${baseLine}\n  ↳ reply-to [id: ${parent.id}] [from: ${parent.fromType}:${parent.fromId}] ${trimReplyContent(parent.content)}`;
          }

          return `${baseLine}\n  ↳ reply-to [id: ${replyContext.parentMessageId}] (missing parent message)`;
        });

        return {
          content: [{
            type: "text" as const,
            text: `Messages (${messages.length}):\n${lines.join("\n")}`,
          }],
          details: {
            messages,
            threadContext: messageEntries
              .filter((entry) => entry.replyContext)
              .map((entry) => ({
                messageId: entry.message.id,
                replyTo: entry.replyContext,
              })),
          },
        };
      } catch (err) {
        /* FNXC:ReadFailureSurfacing 2026-09-25-05:45: STAS-259. This catch covered the inbox read and the
        reply-context read, so a stall answered as payload text and an unreachable inbox looked empty; the flag
        is what makes the agent log say tool_error. "No messages" stays unflagged — that half is a fact. */
        return storeErrorResult("your inbox messages", err);
      }
    },
  };
}

/**
 * Create a `fn_ack_messages` tool: the agent-reachable way to consume one's own inbox messages.
 *
 * FNXC:HeartbeatMessageAck 2026-11-10-02:46 (RUFU-348):
 * The heartbeat re-advertises every unread row on every tick (the pending-message snapshot reads
 * `getInbox({ read: false })`), and until now the only writer of that flag on an agent lane was the
 * post-run sweep, which is gated on a SUCCESSFUL run and covers only the surfaced `limit: 10` preview.
 * An agent that handled a message without owing a further reply, or whose tick answered and then
 * failed, therefore had no way to stop the re-wake: measured on RUFU-344, one answered message produced
 * five reads and four wasted sessions. This tool closes that by letting the recipient record the
 * consumption itself.
 *
 * Contract this surface must keep:
 * - Recipient-scoped. The store primitive used here (`markInboxAsRead`) only flips a row whose
 *   `toId`/`toType` names this agent, so naming another participant's id refuses rather than eats it.
 * - Idempotent. A repeat reports `alreadyRead`, never an error, so an agent that acked before a crash
 *   is not told it did something wrong.
 * - Never throws. A rejecting store is reported per id, because a store stall must not turn a
 *   coordination tool into a thrown turn, but it is flagged: a refused write answers in the shared
 *   store-failure shape (`code: STORE_UNAVAILABLE` plus `isError`), because `AgentLogger` records
 *   `tool_error` only for a flagged result and a swallowed outage reads as a completed call.
 * - `fn_read_messages` stays read-only. Turning a read into an ack would break the deliberate
 *   at-least-once rule that a failed tick still gets to deliver the message again.
 *
 * @param messageStore - MessageStore owning the single `read` flag
 * @param agentId - The agent whose inbox may be consumed
 * @returns ToolDefinition for the `fn_ack_messages` tool
 */
export function createAckMessagesTool(messageStore: MessageStore, agentId: string): ToolDefinition {
  return {
    name: "fn_ack_messages",
    label: "Acknowledge Messages",
    description:
      "Mark your own inbox messages as handled so the heartbeat stops waking you for them. Use it when " +
      "a message needs no reply; a reply sent with `reply_to_message_id` acknowledges its parent by itself. " +
      "Only messages addressed to you are consumed; other ids are refused. Reads never consume: a failed " +
      "turn must still get the message delivered again.",
    parameters: ackMessagesParams,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    execute: async (_id: string, params: Static<typeof ackMessagesParams>, _signal?: any, _onUpdate?: any, _ctx?: any) => {
      const ids = (Array.isArray(params.message_ids) ? params.message_ids : [])
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter((id) => id.length > 0);
      if (ids.length === 0) {
        return {
          content: [{ type: "text" as const, text: "ERROR: message_ids must contain at least one non-empty message id" }],
          details: { acknowledged: 0, alreadyRead: 0, refused: 0, failed: 0 },
        };
      }

      const acknowledged: string[] = [];
      const alreadyRead: string[] = [];
      const refused: string[] = [];
      const failed: string[] = [];
      let firstStoreError: unknown;
      // One id per store call, so one refusing row cannot take its siblings down with it. A duplicate
      // inside the same call lands in alreadyRead, which is the honest report, not a phantom consume.
      for (const messageId of ids) {
        const result = await acknowledgeMessageAsHandled(messageStore, agentId, messageId);
        if (result.outcome === "acknowledged") acknowledged.push(messageId);
        else if (result.outcome === "alreadyRead") alreadyRead.push(messageId);
        else if (result.outcome === "failed") {
          failed.push(messageId);
          if (firstStoreError === undefined) firstStoreError = result.error;
        } else refused.push(messageId);
      }

      /*
      FNXC:SharedStoreErrorShape 2026-11-10-03:05 (RUFU-348):
      A store that refused the acknowledgement write must arrive as the shared store-failure shape, not as
      prose: `AgentLogger` logs `tool_error` only for a result carrying `isError`, so an ack that swallowed
      the outage would be recorded as a completed call (STAS-251's "the tool said nothing and the agent
      assumed it landed"). When part of the batch still consumed, the counts stay in the same result — the
      agent needs to know which ids moved — but the shape and its retry guidance are the composer's.
      */
      if (failed.length > 0 && acknowledged.length === 0 && alreadyRead.length === 0) {
        const composed = storeErrorResult(`the acknowledgement of ${failed.join(", ")}`, firstStoreError, "write");
        return {
          ...composed,
          details: {
            ...composed.details,
            acknowledged: 0,
            alreadyRead: 0,
            refused: refused.length,
            failed: failed.length,
            refusedIds: refused,
            failedIds: failed,
          },
        };
      }

      const summary = `Acknowledged ${acknowledged.length}, already handled ${alreadyRead.length}, `
        + `refused ${refused.length}, store-failed ${failed.length}.`;
      const notes: string[] = [];
      if (refused.length > 0) {
        notes.push(`Refused, not an unread inbox message addressed to you: ${refused.join(", ")}`);
      }
      if (failed.length > 0) {
        notes.push(`Store refused the acknowledgement write for: ${failed.join(", ")}. ${STORE_RETRY_GUIDANCE}`);
      }

      return {
        content: [{
          type: "text" as const,
          text: notes.length > 0 ? `${summary}\n${notes.join("\n")}` : summary,
        }],
        // A partial store refusal is still a refusal: flagged, so the log records a tool_error row.
        ...(failed.length > 0 ? { isError: true as const } : {}),
        details: {
          acknowledged: acknowledged.length,
          alreadyRead: alreadyRead.length,
          refused: refused.length,
          failed: failed.length,
          acknowledgedIds: acknowledged,
          alreadyReadIds: alreadyRead,
          refusedIds: refused,
          failedIds: failed,
        },
      };
    },
  };
}

/*
FNXC:HeartbeatReviewVerdict 2026-11-12-20:36 (RUFU-531):
The heartbeat reviewer lane lost its verdict surface when U10/R9 deleted `fn_review_step`, and nothing
replaced it: a reviewer that finished a real review could only describe it, so the card kept its
`no recorded code review verdict` merge blocker and the dispatch sweep re-woke the same reviewer until
the attempt budget parked the card. This is that replacement, and it is deliberately NARROWER than the
tool it replaces: no rewind, no per-step checkpoints, no review prompt scaffolding (the tombstone guard
in `__tests__/legacy-tombstones.test.ts` forbids resurrecting any of that), and no board move — it
records one pre-merge `code-review` row through the fenced step-result writer and closes the reviewer-run
attempt the dispatch sweep opened. Every candidacy rule, the review-input proof, and the fingerprint
parity with the merge door live in `./review/record-review-verdict.ts`, not here.

Two surface rules are load-bearing and are enforced in the body, not only in the schema, because a unit
test can call `execute` directly:
- NO FINGERPRINT PARAMETER. A reviewer that could state its own review-input digest could approve
  content the engine never measured. The engine measures it, and a supplied key is refused outright.
- NO VERDICT DEFAULT. A missing or unknown verdict errors. Defaulting it is exactly how a lane launders
  "the session ended" into an approval.
*/
export const recordReviewVerdictParams = Type.Object({
  verdict: Type.Union([Type.Literal("APPROVE"), Type.Literal("APPROVE_WITH_NOTES"), Type.Literal("REVISE")], {
    description:
      "Your review decision for this card's code-review gate. `APPROVE_WITH_NOTES` still approves and "
      + "carries advisory notes; `REVISE` requires at least one open finding (or a summary naming a hard "
      + "blocker) and sends the card back through the ordinary remediation lane. There is no default.",
  }),
  summary: Type.String({
    description:
      "One-line outcome of the review. Persisted as the gate row's output/notes for the implementer and "
      + "the operator; never recorded in run-audit.",
  }),
  findings: Type.Optional(Type.Array(Type.Object({
    title: Type.String({ description: "Short finding headline the implementer will read." }),
    body: Type.String({ description: "What is wrong and what would satisfy the review." }),
    severity: Type.Optional(Type.Union(
      [Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("critical")],
      { description: "Advisory weight. An unresolved finding at or above the gate threshold blocks a REVISE from being downgraded." },
    )),
    filePath: Type.Optional(Type.String({ description: "File the finding points at, when it is a file-level objection." })),
    line: Type.Optional(Type.Number({ description: "Line the finding points at, when known." })),
  }, { description: "Concrete review objection. Carried verbatim into the remediation lane." }))),
});

/**
 * Heartbeat-lane reviewer verdict tool. Registered ONLY on a task-scoped heartbeat wake, so the calling
 * agent identity and the bound card come from injected lane context, never from tool parameters: the
 * seam then proves reviewer identity against the reviewer-run ledger and reads candidacy off the live
 * row. It never moves a card, never touches a reviewer-run row it does not own, and never writes a
 * board column.
 */
export function createRecordReviewVerdictTool(deps: {
  store: TaskStore;
  agentId: string;
  currentTaskId: string;
  getRunContextFor?: (taskId: string) => RunMutationContext | undefined;
}): ToolDefinition {
  const { store, agentId, currentTaskId } = deps;
  return {
    name: "fn_record_review_verdict",
    label: "Record Review Verdict",
    description:
      "Record your code-review verdict for THIS card's pre-merge code-review gate, and close the "
      + "reviewer-run attempt this wake opened. Call it once after you finish reviewing, with the verdict "
      + "you actually reached. The engine measures the review input itself - there is no fingerprint "
      + "parameter to fill in. If it refuses, the verdict genuinely cannot be recorded (a verdict or "
      + "content proof already stands, the content moved under you, or the measurement failed): report the "
      + "refusal in your final message instead of inventing a verdict to satisfy the tool.",
    parameters: recordReviewVerdictParams,
    // The third argument is the wake's own cancellation signal; forwarding it is what makes an aborted
    // run report `aborted` rather than writing a verdict nobody asked for anymore.
    execute: async (_id: string, params: Static<typeof recordReviewVerdictParams>, signal?: AbortSignal) => {
      const body = params as Record<string, unknown>;
      const refusal = (message: string, code: string) => ({
        content: [{ type: "text" as const, text: `ERROR: ${message}` }],
        details: { taskId: currentTaskId, code },
        isError: true as const,
      });

      /*
      A content-proof key is unrepresentable in the declared schema, so reaching this check means a client
      sent something the schema never offered. Refusing beats ignoring: silently dropping the field would
      let a caller believe its own digest was used.
      */
      const suppliedProofKeys = [
        "reviewInputFingerprint",
        "reviewedCommitSha",
        "fingerprint",
        "diffFingerprint",
        "baseCommitSha",
      ].filter((key) => body[key] !== undefined);
      if (suppliedProofKeys.length > 0) {
        return refusal(
          `Content proof is measured by the engine, never supplied by a reviewer. Remove ${suppliedProofKeys.join(", ")} and call again with just verdict, summary, and findings.`,
          "caller-supplied-proof",
        );
      }
      const verdict = body.verdict;
      if (!(HEARTBEAT_REVIEW_VERDICTS as readonly string[]).includes(String(verdict))) {
        return refusal(
          `A verdict is required and must be one of ${HEARTBEAT_REVIEW_VERDICTS.join(", ")}; nothing was recorded and no verdict was assumed.`,
          "verdict-missing",
        );
      }
      const summary = typeof body.summary === "string" ? body.summary.trim() : "";
      if (!summary) {
        return refusal("A one-line review summary is required; nothing was recorded.", "summary-missing");
      }

      const findings: fusionCore.WorkflowReviewFinding[] = Array.isArray(body.findings)
        ? (body.findings as Array<Record<string, unknown>>).map((finding, index) => ({
          id: `heartbeat-${index + 1}`,
          title: typeof finding.title === "string" ? finding.title : `Review finding ${index + 1}`,
          body: typeof finding.body === "string" ? finding.body : (typeof finding.title === "string" ? finding.title : ""),
          severity: finding.severity as fusionCore.WorkflowReviewFinding["severity"],
          ...(typeof finding.filePath === "string" ? { filePath: finding.filePath } : {}),
          ...(typeof finding.line === "number" ? { line: finding.line } : {}),
        }))
        : [];

      try {
        const result = await recordHeartbeatReviewVerdict(
          { store, ...(deps.getRunContextFor ? { getRunContextFor: deps.getRunContextFor } : {}) },
          {
            // Candidacy is re-read from the LIVE row inside the seam; this carries identity only.
            task: { id: currentTaskId },
            callingAgentId: agentId,
            input: {
              verdict: verdict as HeartbeatReviewVerdict,
              summary,
              ...(findings.length ? { findings } : {}),
            },
            ...(signal ? { signal } : {}),
          },
        );
        if (result.outcome === "recorded") {
          return {
            content: [{
              type: "text" as const,
              text: `Recorded ${result.verdict} on ${currentTaskId}'s code-review gate (${result.fingerprintState} review input)${result.ledgerClosed ? "; the reviewer-run attempt is closed" : ""}.`,
            }],
            details: {
              taskId: currentTaskId,
              outcome: result.outcome,
              verdict: result.verdict,
              fingerprintState: result.fingerprintState,
              ledgerClosed: result.ledgerClosed,
              ledgerAlreadySettled: result.ledgerAlreadySettled,
            },
          };
        }
        if (result.code === "already-proven") {
          // Idempotent: the verdict already stands. Success-shaped, so a re-wake cannot read it as a failure.
          return {
            content: [{ type: "text" as const, text: result.message }],
            details: {
              taskId: currentTaskId,
              outcome: "already-recorded",
              code: result.code,
              recordedVerdict: result.recordedVerdict ?? null,
              ledgerClosed: result.ledgerClosed,
            },
          };
        }
        return {
          content: [{ type: "text" as const, text: `ERROR: ${result.message}` }],
          details: { taskId: currentTaskId, outcome: "refused", code: result.code, ledgerClosed: false },
          isError: true as const,
        };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } catch (err: any) {
        return storeErrorResult("review verdict recording", err);
      }
    },
  };
}
