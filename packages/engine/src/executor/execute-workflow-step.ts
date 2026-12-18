/**
 * FNXC:CodeOrganization 2026-08-03-15:20:
 * executeWorkflowStep peeled from TaskExecutor (U4).
 *
 * Runs a single workflow step (prompt/skill/review) as an agent session with
 * structured verdict parsing, browser-verification probing, and await-input
 * sentinel handling.
 */
import { exec } from "node:child_process";
import { promisify } from "node:util";
import type {
  AgentStore,
  ResolvedTaskOutputLanguage,
  Settings,
  Task,
  TaskStore,
  WorkflowPromptStepInput,
  WorkflowReviewKind,
  WorkflowStep,
  WorkflowStepResult,
} from "@fusion/core";
import {
  applyNonInteractiveGitEnv,
  applyReviewSeverityGate,
  buildOperatorLanguageDirective,
  computePlanApprovalFingerprint,
  isOpenWorkflowReviewFinding,
  MAX_WORKFLOW_REVIEW_FINDINGS,
  PLAN_REVIEW_GROUP_ID,
  finalizePlanningSegment,
  resolveExecutorFallbackModel,
  resolvePersistAgentThinkingLog,
  resolveReviewBlockingSeverity,
  resolveWorkflowStepTimeoutBudget,
  resolveWorkflowStepVerdictRequirement,
  requiresContentReviewProof,
  resolveValidatorFallbackModel,
  resolveTaskOutputLanguage,
  startPlanningSegment,
} from "@fusion/core";
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { probeReviewCheckout } from "../worktree/review-checkout-clean.js";
import { createPostMergeEvidenceTools } from "./post-merge-evidence-tools.js";
import { createTaskPromptWriteTool } from "./shared-worker-tools.js";
import { createPlanReviewVerdictTool } from "./plan-review-verdict-tool.js";
import type { PluginRunner } from "../plugins/plugin-runner.js";
import { AgentLogger } from "../agents/agent-logger.js";
import type { SessionBoundaryDescriptor } from "../agents/agent-runtime.js";
import { buildSystemPromptWithInstructions } from "../agents/agent-instructions.js";
import { buildRequestVolatileContext, appendRequestVolatileContext } from "../execution/prompt-layers.js";
import { workflowStepTaskIdentityLine } from "../execution/step-session-executor.js";
import {
  createResolvedAgentSession,
  extractRuntimeHint,
  resolveExecutorFallbackThinkingLevel,
  resolveExecutorSessionModel,
  resolveExecutorThinkingLevel,
  resolveValidatorFallbackThinkingLevel,
  resolveValidatorSessionModel,
  resolveValidatorThinkingLevel,
} from "../agents/agent-session-helpers.js";
import {
  buildUserCommentsPromptSection,
  selectUserCommentsForAgentContext,
} from "../agents/agent-user-comments.js";
import { buildSessionSkillContext } from "../cli-runtime/session-skill-context.js";
import {
  extractCommandBinaries,
  formatEnvironmentCapabilitiesSection,
  probeEnvironmentCapabilities,
  type EnvironmentCapabilityProbe,
} from "../environment/environment-capabilities.js";
import { checkSessionError } from "../errors/usage-limit-detector.js";
import {
  requiredArtifactMissingValue,
  requiredArtifactReadFailedValue,
} from "../execution/required-workflow-artifacts.js";
/*
 * FNXC:ReviewInputTypeSafety 2026-11-29-04:47 (RUFU-771): the shared allowlist decision plus its refusal.
 * `review-metadata-refusal.ts` states why a malformed entry refuses the step rather than being filtered.
 */
import { evaluateReadonlyMcpAllowlist } from "./json-string-list.js";
import { refuseMalformedReviewMetadata } from "./review-metadata-refusal.js";
import { accumulateSessionTokenUsage } from "../execution/session-token-usage.js";
import { createAssistantStreamCapture } from "../execution/assistant-text-capture.js";
import { beginStepOutputCapture } from "./step-output-retention.js";
import { describeModel, formatModelMarkerDetails, promptWithFallback } from "../pi.js";
import {
  detectExternalIntegrationEvidenceGaps,
  formatExternalIntegrationEvidenceDiagnostic,
} from "../spec-validation/external-integration-evidence.js";
import {
  detectSelfConsumingPremises,
  formatSelfConsumingPremiseDiagnostic,
} from "../spec-validation/plan-premise-shape.js";
import { createRunAuditor, type EngineRunContext } from "../util/run-audit.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import {
  ReadonlyViolationError,
  filterCustomToolsForReadonly,
} from "../workflows/workflow-step-tool-policy.js";
import { executorLog } from "../logger.js";
import { mergeEffectiveSettings, mergeEffectiveSettingsWithProvenance } from "../project/effective-settings.js";
import { injectReviewAdvisoryNotes } from "./workflow-step-failure-injection.js";
import { parseAwaitInputQuestionToolCall } from "./await-input-parse.js";
import {
  augmentSessionSkillsForBrowserStep,
  formatAgentBrowserAvailabilityLog,
  probeAgentBrowserAvailability,
  type AgentBrowserExec,
} from "./browser-probe.js";
import { isWorkflowStepSkillDiscoverable, mergeAdditionalSkillPaths } from "./skill-path-helpers.js";
import { createSeenSteeringIds } from "./task-predicates.js";
import {
  applyPostMergeBlockingGate,
  parseWorkflowStepNotesRepair,
  parseWorkflowStepOutput,
  parseWorkflowStepVerdictRepair,
  workflowStepMissingVerdictNotice,
  workflowStepVerdictNoNotesNotice,
  WORKFLOW_STEP_NOTES_REPAIR_PROMPT,
  WORKFLOW_STEP_VERDICT_REPAIR_PROMPT,
  type WorkflowStepOutcome,
  type WorkflowStepVerdictNoNotesReason,
} from "./workflow-step-verdict.js";
import { resolveDiffBaseRefWithProvenance, type DiffBaseProvenance } from "./worktree-git-refs.js";
import { resolveIntegrationBranch } from "../merge/integration-branch.js";
import { emitReviewInputBaseDrift } from "../merge/merge-content-capture.js";
import {
  EMPTY_REVIEW_DIFF_FINGERPRINT,
  probeReviewChangesSinceCommit,
  probeSingularReviewDiffFingerprint,
  resolveContentReviewInputProof,
} from "../worktree/review-diff-fingerprint.js";
import {
  classifyReviewInlineFixRecapture,
  isFastForwardAdvance,
  readHeadSha,
} from "../worktree/review-inline-fix-recapture.js";
// FNXC:PlanReviewConvergence 2026-08-15-22:15: FN-8768 convergence primer + revision-key classifier (restored post-wave-18).
import { buildGraphPlanReviewConvergenceContext, buildReviewConvergenceContext, optionalStepRevisionKey } from "./optional-step-revision.js";
// FNXC:CommandCenterActivity 2026-08-15-22:15: FN-8868 usage telemetry + session boundaries (restored post-wave-18).
import { attachAgentUsageTelemetry, emitAgentSessionStart } from "../agents/agent-usage-telemetry.js";

const execAsync = promisify(exec);

export const WORKFLOW_STEP_NOTES_REPAIR_TIMEOUT_MS = 120_000;
export const WORKFLOW_STEP_VERDICT_REPAIR_TIMEOUT_MS = 120_000;

/** The tool name a Plan Review round hands its own gate verdict back through. */
export const PLAN_REVIEW_VERDICT_TOOL_NAME = "fn_record_plan_review_verdict";

export interface ReviewGateToolPolicyInput {
  isPlanReviewStep: boolean;
  isReviewTypeStep: boolean;
  mode: string | undefined;
  phase: string | undefined;
  reviewerInlineFixes: boolean;
}

export interface ReviewGateToolPolicy {
  /** The verdict surface for THIS gate — never another gate's, never empty for a review-gate wake. */
  verdictToolNames: string[];
  /** The role's pen, which stays opt-in on `reviewerInlineFixes`. */
  penToolNames: string[];
}

/*
FNXC:ReviewGateVerdictSurface 2026-12-07-03:50 (RUFU-1322):
THE TOOL-POLICY INVARIANT, stated as one pure function so the offer, the allowlist, and the tests read one
spelling.

Measured 2026-12-03T10:43:34Z on STAS-527: a Plan Review wake's tool set was the readonly review surface
plus `fn_task_prompt_write` — the PLANNER'S pen — and no verdict surface at all. The round produced real
findings, wrote nothing durable, and the card sat on `plan-review-pending` with a growing stall counter
while the claim retired honestly on `lane-leg-clean`. The pen is a convenience the setting grants; the
verdict surface is what makes the role's output durable, and it was the one thing missing.

So the rule is: a prompt-mode, pre-merge review-gate dispatch always carries the verdict surface for its
OWN gate. Plan Review gets `fn_record_plan_review_verdict`, unconditional on `reviewerInlineFixes`.
Code review keeps its existing `fn_record_review_verdict` path (`agent-heartbeat.ts`'s injection for the
heartbeat lane, unchanged here — RUFU-718 owns what a code reviewer may write, and this card does not
widen it), which is why `verdictToolNames` is empty for a non-Plan-Review step: this function only names
what THIS dispatch site adds, and a code-review step must not be handed the plan gate's pen or verdict
surface. Post-merge verification stays evidence-only: its phase has no plan gate to answer for.
*/
export function reviewGateToolPolicy(input: ReviewGateToolPolicyInput): ReviewGateToolPolicy {
  const reviewGateWake = input.isReviewTypeStep
    && input.mode === "prompt"
    && input.phase !== "post-merge";
  if (!reviewGateWake) return { verdictToolNames: [], penToolNames: [] };
  if (!input.isPlanReviewStep) return { verdictToolNames: [], penToolNames: [] };
  return {
    verdictToolNames: [PLAN_REVIEW_VERDICT_TOOL_NAME],
    penToolNames: input.reviewerInlineFixes ? ["fn_task_prompt_write"] : [],
  };
}

/*
FNXC:ReviewGateVerdictSurface 2026-12-07-03:50 (RUFU-1322):
Observes the round's own pen so a verdict can tell "the reviewer rewrote the plan and approved it" (the
sanctioned flow) from "someone re-specified this card under the round" (a refusal, `artifact-drift`). The
flag is set only when the write did not report an error, so a failed pen cannot launder a drift refusal.
Cast rather than re-typed signature: `ToolDefinition.execute` is generic over its own params schema and this
wrapper changes none of it.
*/
function withPromptWriteObserved(tool: ToolDefinition, onWritten: () => void): ToolDefinition {
  const inner = tool.execute;
  return {
    ...tool,
    execute: (async (...args: Parameters<typeof inner>) => {
      const result = await inner(...args);
      if (!result || (result as { isError?: boolean }).isError !== true) onWritten();
      return result;
    }) as typeof inner,
  };
}

/*
FNXC:WorkflowStepTimeoutLane 2026-11-19-05:38 (RUFU-684):
Identity and enum constants for the `task:workflow-step-timeout` row. The synthetic agent identity exists
so a timed-out attempt is still counted when the caller has no run context (per-repository workspace
reviews and non-run callers routinely do not) -- a row that only lands when a run happened to be
trackable would leave the exact population this event was created to measure invisible. The phase value
names what the caller actually omitted: `WorkflowStep.phase` is optional, and defaulting it to
`pre-merge` would turn an unknown into a claim about which side of the merge the attempt ran on.
*/
const WORKFLOW_STEP_TIMEOUT_AUDIT_AGENT_ID = "workflow-step-timeout";
const WORKFLOW_STEP_TIMEOUT_PHASE_UNSPECIFIED = "unspecified";

type WorkflowStepNotesRepairOutcome = "repaired" | Exclude<WorkflowStepVerdictNoNotesReason, "reused-empty">;
type WorkflowStepVerdictRepairOutcome = "repaired" | "empty" | "timed-out" | "failed-soft" | "unavailable";

/** Find the current reusable review result for one node, scope generation, and exact input fingerprint. */
export function findReusableReviewResult(
  task: Pick<Task, "workflowStepResults">,
  workflowStepId: string,
  reviewInputFingerprint: string | undefined,
  repositoryScopeRevision: number | undefined,
): WorkflowStepResult | undefined {
  if (!reviewInputFingerprint) return undefined;
  return (task.workflowStepResults ?? []).find((result) =>
    result.workflowStepId === workflowStepId
      && result.reviewInputFingerprint === reviewInputFingerprint
      && result.repositoryScopeRevision === repositoryScopeRevision
      && result.status !== "pending"
      && result.supersededAt === undefined
      && result.bypassedAt === undefined
      && result.verdict !== undefined,
  );
}

/*
FNXC:ReviewConvergence 2026-08-28-10:57:
Prior findings alone cannot tell a reviewer whether a defect was fixed or ignored. Render a separate
Git-derived changed-since block so the next same-gate round can make that distinction; workspace
reviews omit it because the singular worktree is not authoritative for their repository set.
*/
export async function buildCodeReviewChangeSummaryBlock(
  task: Pick<Task, "workflowStepResults" | "workspaceWorktrees">,
  workflowStepId: string,
  worktreePath: string,
): Promise<string | undefined> {
  if (task.workspaceWorktrees !== undefined) return undefined;
  const ownResult = task.workflowStepResults?.find((result) => result.workflowStepId === workflowStepId);
  const previousReviewedCommit = ownResult?.priorAttempts?.[0]?.reviewedCommitSha;
  if (!previousReviewedCommit) return undefined;

  const changedSince = await probeReviewChangesSinceCommit(worktreePath, previousReviewedCommit);
  if (changedSince.state === "frozen") {
    return `### Changed since your previous review
No commits landed since your previous review; the reviewed code is unchanged.
Maintain each prior finding by ID if it still applies, or approve. Do not derive new findings from unchanged code.`;
  }
  if (changedSince.state !== "changed") return undefined;

  const commitLabel = changedSince.commitCount === 1 ? "commit" : "commits";
  const files = changedSince.changedFiles.map((file) => `- ${file}`);
  if (changedSince.totalChangedFileCount > changedSince.changedFiles.length) {
    files.push(`- ... (${changedSince.totalChangedFileCount - changedSince.changedFiles.length} more files truncated)`);
  }
  return [
    "### Changed since your previous review",
    `${changedSince.commitCount} ${commitLabel} landed since the commit reviewed in your previous round.`,
    "Changed files:",
    ...files,
    ...(changedSince.shortstat ? [`Diff stat: ${changedSince.shortstat}`] : []),
  ].join("\n");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirror TaskExecutor method/map surface
type AnyFn = (...args: any[]) => any;

export type ExecuteWorkflowStepDeps = {
  store: TaskStore;
  rootDir: string;
  options: {
    pluginRunner?: PluginRunner;
    agentStore?: AgentStore | null;
    onAgentText?: (taskId: string, delta: string) => void;
    onAgentTool?: (taskId: string, toolName: string, detail?: string) => void;
    [k: string]: unknown;
  };
  activePlanningWorkflowSessions: Set<string>;
  activeWorkflowStepSessions: Map<string, AgentSession>;
  getRunContextFor: (taskId: string) => EngineRunContext | undefined;
  captureModifiedFiles: AnyFn;
  createSpawnAgentTool: AnyFn;
  /** FNXC:CodeOrganization 2026-08-03-22:25: plan-review prompt-write uses shared free factory */
  sharedWorkerTools: import("./shared-worker-tools.js").SharedWorkerToolsDeps;
  deleteActiveWorkflowStepSession: AnyFn;
  getAssignedAgentRuntimeConfig: AnyFn;
  getAuthoritativeAssignedAgent: AnyFn;
  readTaskArtifact: AnyFn;
  resolveInstructionsForRole: AnyFn;
  /**
   * FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267): parts-form sibling of
   * `resolveInstructionsForRole`. A workflow-step session rebuilds its system prompt for every step of
   * every card, so it needs the config-time half in the prompt and the agent's memory bodies / rating
   * summary on the step request instead of inside the serialized head.
   */
  resolveInstructionPartsForRole: AnyFn;
  resolveMcpServers: AnyFn;
  setActiveWorkflowStepSession: AnyFn;
};

export async function executeWorkflowStep(
  deps: ExecuteWorkflowStepDeps,
  task: Task,
  workflowStep: WorkflowStep,
  worktreePath: string,
  settings: Settings,
  taskEnv?: NodeJS.ProcessEnv,
  /*
  FNXC:WorkspaceReviewScope 2026-08-26-09:12:
  `diffBaseCommitSha` overrides the SINGULAR `task.baseCommitSha` when a caller runs this step against
  a checkout that does not share it. A workspace Code Review does exactly that: it invokes the step
  once per SUB-REPOSITORY worktree, each with its own base recorded in
  `task.workspaceWorktrees[repo].baseCommitSha`.

  Without the override the scope capture resolved the singular base inside a sub-repo, found nothing,
  and told the reviewer "(no modified files detected for this task)". Measured on a real multi-repo
  card whose executor had COMMITTED in both repositories: the reviewer went looking, could not see the
  committed fixtures inside its own scope, and reported them as never delivered — a factual, confident
  rejection produced entirely by a wrong diff base.
  */
  stepOptions?: {
    unattended?: boolean;
    principalAgentId?: string;
    outputLanguage?: ResolvedTaskOutputLanguage;
    sessionBoundary?: SessionBoundaryDescriptor;
    diffBaseCommitSha?: string;
    /** Node-captured proof for singular content-binding reviews; prevents a second Git probe. */
    reviewInputFingerprint?: string;
    /** Identifies the repository inspected by a per-repository workspace dispatch. */
    dispatchLabel?: string;
    /** Run-scoped graph cancellation fence for session creation and registration. */
    signal?: AbortSignal;
  },
): Promise<WorkflowStepOutcome> {
    const graphSignal = stepOptions?.signal;
    const graphAbortedOutcome = (): WorkflowStepOutcome => ({
      success: false,
      error: "workflow graph execution cancelled",
      failureValue: "aborted",
    });
    if (graphSignal?.aborted) return graphAbortedOutcome();
    const diffBaseCommitSha = stepOptions?.diffBaseCommitSha ?? task.baseCommitSha;
    let toolMode: "coding" | "readonly" = workflowStep.toolMode || "readonly";
    // (U3) Genuinely-unattended run — set FUSION_HEADLESS=1 below so skills record
    // assumptions and proceed instead of parking on a question. Explicit opt-in
    // only (default false = board run); see runGraphCustomNode / KTD-3.
    const unattended = stepOptions?.unattended === true;
    /*
    FNXC:WorkflowReviewFindings 2026-08-05-06:29:
    reviewKind is carried from graph synthesis (cfg.reviewKind / optional-group context) so prompt
    nodes that classify as plan/code review emit the structured findings schema and return
    normalized findings on the step outcome for the Review tab.
    */
    const workflowStepMetadata = workflowStep as WorkflowStep & {
      optionalGroupId?: string;
      reviewKind?: "plan" | "code";
      reviewCanFixInline?: boolean;
      requireExternalIntegrationEvidence?: boolean;
    };
    const optionalGroupId = workflowStepMetadata.optionalGroupId;
    const effectiveWorkflowStepId = optionalGroupId ?? workflowStep.id.replace(/^graph:/, "");
    const isContentBindingStep = requiresContentReviewProof(effectiveWorkflowStepId, workflowStepMetadata);
    /*
    FNXC:PlanReviewConvergence 2026-08-04-06:35 (FN-8768; restored 2026-08-15-22:15 after the wave-18
    executor.ts shell-ification dropped it): a RENAMED inner step of the canonical Plan Review optional
    group is still Plan Review — classify by group id, not only by the default id/name.
    */
    const isPlanReviewStep = workflowStep.id === "graph:plan-review-step"
      || workflowStep.name === "Plan Review"
      || optionalGroupId === PLAN_REVIEW_GROUP_ID;
    const planReviewRevisionKey = optionalStepRevisionKey(optionalGroupId, workflowStep.name);
    const isReviewTypeWorkflowStep =
      isPlanReviewStep
      || workflowStepMetadata.reviewCanFixInline === true
      || /(?:^|\b)(?:review|verification)(?:\b|$)/i.test(workflowStep.name)
      || optionalGroupId === "plan-review"
      || optionalGroupId === "code-review"
      || optionalGroupId === "browser-verification";
    /*
     * FNXC:WorkflowReviewers 2026-09-03-05:40:
     * Graph execution supplies the raw project settings map, but `reviewerInlineFixes` is workflow-owned and absent from `DEFAULT_PROJECT_SETTINGS`. Resolve the review step's effective workflow settings once so both its declaration default and an operator's stored value reach the tool-policy decision; reading the raw map made both unreachable. The two-tier merge still lets an explicit base value win over a declaration default.
     */
    const effectiveReviewSettings = isReviewTypeWorkflowStep
      ? await mergeEffectiveSettings(deps.store, task, settings).catch(() => settings)
      : settings;
    const reviewerInlineFixesEnabled = (effectiveReviewSettings as Settings & { reviewerInlineFixes?: boolean }).reviewerInlineFixes === true;
    const allowReviewerInlineFixes = workflowStep.phase !== "post-merge" && reviewerInlineFixesEnabled && isReviewTypeWorkflowStep && workflowStep.mode === "prompt";
    if (workflowStep.phase === "post-merge" && isReviewTypeWorkflowStep) toolMode = "readonly";
    /*
    FNXC:ReviewGateVerdictSurface 2026-12-07-03:50 (RUFU-1322):
    The tool policy is decided ONCE by `reviewGateToolPolicy` and consumed here, so the pen decision, the
    verdict-surface decision, and the parity test all read the same conjunction. Deriving the pen flag from
    the policy (rather than re-spelling `allowReviewerInlineFixes && isPlanReviewStep`) is what keeps a
    future edit from giving one surface without the other.
    */
    const gateToolPolicy = reviewGateToolPolicy({
      isPlanReviewStep,
      isReviewTypeStep: isReviewTypeWorkflowStep,
      mode: workflowStep.mode,
      phase: workflowStep.phase,
      reviewerInlineFixes: reviewerInlineFixesEnabled,
    });
    const allowPlanReviewPromptWrite = gateToolPolicy.penToolNames.includes("fn_task_prompt_write");
    const offerPlanReviewVerdictTool = gateToolPolicy.verdictToolNames.includes(PLAN_REVIEW_VERDICT_TOOL_NAME);
    if (allowReviewerInlineFixes && !isPlanReviewStep) {
      toolMode = "coding";
    }
    const requireExternalIntegrationEvidence =
      workflowStepMetadata.requireExternalIntegrationEvidence === true;
    /*
    FNXC:ReviewInputTypeSafety 2026-11-29-04:45 (RUFU-771):
    A persisted `readonlyMcpServers` element that is not a string refuses this step instead of crashing the
    dispatch. The refusal, its reasoning, and why it does not filter live in `review-metadata-refusal.ts`;
    the returned outcome carries no verdict and no `reviewInputFingerprint`, so no approval can be minted
    over review input that was never measured.
    */
    const readonlyMcpDecision = evaluateReadonlyMcpAllowlist(
      workflowStepMetadata.readonlyMcpServers,
      toolMode === "readonly",
    );
    const malformedMetadataRefusal = await refuseMalformedReviewMetadata(readonlyMcpDecision, {
      stepName: workflowStep.name,
      taskId: task.id,
      log: (message) => deps.store.logEntry(task.id, message),
    });
    if (malformedMetadataRefusal) return malformedMetadataRefusal;
    const readonlyMcpServerAllowlist = readonlyMcpDecision.allowlist;
    /*
     * FNXC:McpConfig 2026-09-01-06:06:
     * A read-only step may use MCP from explicitly named servers without coding-mode promotion,
     * which would expose the adjacent accepted write-capability gap. Coding steps pass no readonly
     * MCP policy because their ordinary MCP behavior is deliberately unchanged.
     */
    const allowReadonlyMcpTools = toolMode === "readonly" && readonlyMcpServerAllowlist.length > 0;

    /*
     * FNXC:WorkflowReviewSpecInjection 2026-07-18-18:15:
     * FN-7561 established that review agents cannot reliably locate the project-root PROMPT.md from a task worktree. Load it once through the store and embed it for every review-type node. FN-8288 extends that invariant beyond Plan Review: approved planning revisions are authoritative, the original task description is historical, and a failed artifact read must stay visible instead of silently restoring superseded scope.
     */
    let workflowReviewSpecArtifact: string | undefined;
    if (isReviewTypeWorkflowStep) {
      try {
        workflowReviewSpecArtifact = await deps.readTaskArtifact(task.id, "PROMPT.md");
      } catch (error) {
        const diagnostic = `PROMPT.md could not be read because task storage failed; ${workflowStep.name} must retry without replanning. ${error instanceof Error ? error.message : String(error)}`;
        await deps.store.logEntry(task.id, `[pre-merge] ${workflowStep.name} artifact read failed: ${diagnostic}`);
        return {
          success: false,
          error: diagnostic,
          output: diagnostic,
          failureValue: requiredArtifactReadFailedValue("PROMPT.md"),
        };
      }
    }
    const workflowReviewSpecText = typeof workflowReviewSpecArtifact === "string" ? workflowReviewSpecArtifact : "";
    const planReviewSpecText = isPlanReviewStep ? workflowReviewSpecText : "";
    const latestTaskForUserComments = await deps.store.getTask(task.id).catch(() => task);
    const sameGateStepId = effectiveWorkflowStepId;
    /*
    FNXC:ReviewConvergence 2026-08-28-10:57:
    Plan Review must assemble convergence from a fresh task snapshot because disputes recorded during
    remediation land after the executor's original task argument was captured. Code Review and Plan
    Review therefore share this read, with the stale argument retained only as the storage-failure fallback.
    */
    const planReviewConvergenceContext = isPlanReviewStep
      ? buildGraphPlanReviewConvergenceContext(latestTaskForUserComments, planReviewRevisionKey)
      : "";
    /*
    FNXC:EnvironmentCapabilities 2026-09-22-03:05:
    Graph Plan Review uses the same project-root evidence as triage, so host-only absence cannot demote a confirmed wrapper gate between planning and review.
    */
    const planReviewEnvironmentCapabilities = isPlanReviewStep
      ? await probeEnvironmentCapabilities({
        extraCommands: [
          ...extractCommandBinaries(settings.testCommand),
          ...extractCommandBinaries(settings.buildCommand),
        ],
        testCommand: settings.testCommand,
        buildCommand: settings.buildCommand,
        rootDir: deps.rootDir,
        projectId: deps.store.getProjectId?.() ?? deps.rootDir,
      }).catch((): EnvironmentCapabilityProbe => ({ capabilities: [], degraded: true }))
      : undefined;
    const planReviewEnvironmentCapabilitiesBlock = planReviewEnvironmentCapabilities
      ? formatEnvironmentCapabilitiesSection(planReviewEnvironmentCapabilities)
      : "";

    /*
    FNXC:PlanReview 2026-07-21-16:30:
    Review steps must never approve or execute against an unavailable contract. Confirmed missing or whitespace-only PROMPT.md fails closed before reviewer creation; typed recovery routes ownership back to planning without spending the review-revision budget.
    */
    if (isReviewTypeWorkflowStep && !workflowReviewSpecText.trim()) {
      const diagnostic = `PROMPT.md could not be loaded; ${workflowStep.name} cannot approve without the authoritative task contract.`;
      await deps.store.logEntry(
        task.id,
        `[pre-merge] ${workflowStep.name} refused to run without PROMPT.md: ${diagnostic}`,
      );
      return {
        success: false,
        revisionRequested: true,
        output: `REVISE: ${diagnostic}`,
        verdict: "REVISE",
        notes: diagnostic,
        failureValue: requiredArtifactMissingValue(["PROMPT.md"]),
      };
    }

    if (isPlanReviewStep && requireExternalIntegrationEvidence) {
      /*
       * FNXC:PlanValidation 2026-06-30-09:03:
       * Coding (per-step review) intentionally keeps external-integration evidence as a Plan Review gate. Enforce it here, not in triage, so only workflows that set `requireExternalIntegrationEvidence` block and failures route through the graph's normal plan-replan loop.
       */
      const evidenceGaps = detectExternalIntegrationEvidenceGaps({
        promptContent: planReviewSpecText,
      });
      if (evidenceGaps.length > 0) {
        const diagnostic = formatExternalIntegrationEvidenceDiagnostic(evidenceGaps);
        const output = `REVISE: ${diagnostic}`;
        await deps.store.logEntry(
          task.id,
          `[pre-merge] Plan Review deterministic external-integration evidence check requested revision: ${diagnostic}`,
        );
        return {
          success: false,
          revisionRequested: true,
          output,
          verdict: "REVISE",
          notes: diagnostic,
        };
      }
    }

    /*
     * FNXC:PlanPremiseAuthoring 2026-11-18-06:36 (RUFU-727 Step 5):
     * A plan that premises an ABSENCE on a path its own File Scope promises to write is self-contradictory
     * on its face, and the contradiction is resolvable from the two sections alone. Refusing it here is the
     * whole point: discovered at the release door instead, the same shape costs a bounded pickaxe scan per
     * premise and ends as `premise-invalidated-by-delivery` — a card that finished its work and cannot be
     * released while its own delivery is attached, re-planning forever because a re-plan cannot make an
     * absence premise survive a delivery that removes it.
     *
     * Unlike the external-integration check above this needs no node flag: `## Plan Premises` is mandatory
     * on every planned card, so the shape gate applies to every Plan Review. It is deterministic — no
     * reviewer agent, no model call, no review-revision budget unit — and returns the same REVISE shape the
     * graph's plan-replan loop already consumes.
     */
    if (isPlanReviewStep) {
      const premiseFindings = detectSelfConsumingPremises({ promptContent: planReviewSpecText });
      if (premiseFindings.length > 0) {
        const diagnostic = formatSelfConsumingPremiseDiagnostic(premiseFindings);
        await deps.store.logEntry(
          task.id,
          `[pre-merge] Plan Review deterministic plan-premise shape check requested revision: ${diagnostic}`,
        );
        return {
          success: false,
          revisionRequested: true,
          output: `REVISE: ${diagnostic}`,
          verdict: "REVISE",
          notes: diagnostic,
        };
      }
    }

    // Compute the diff scope so the workflow step agent reviews only what THIS
    // task changed — not unrelated files it might wander into. Without this,
    // open-ended review prompts (e.g. "verify visual polish") have been
    // observed to spend the entire timeout budget reading pre-existing files
    // that match the task description's keywords. See FN-3327 post-mortem.
    const scopedFiles = await deps.captureModifiedFiles(worktreePath, diffBaseCommitSha, task.id, undefined, "workflow-step-handler");
    let diffShortstat: string | undefined;
    let reviewInputFingerprint: string | undefined;
    /*
    FNXC:ReviewInputBaseIdentity 2026-12-12-00:55 (RUFU-734):
    The base the review input was actually measured against. It travels with the fingerprint onto the
    persisted step row (`reviewInputBaseSha`) so the merge door and any recapture read THE recorded
    value instead of re-deriving a base whose inputs may have moved between dispatch and merge. The
    same head then yields exactly one fingerprint across dispatch, recapture, and the door.
    */
    let reviewInputBaseSha: string | undefined;
    let planReviewArtifactFingerprint: string | undefined;
    let reviewedCommitSha: string | undefined;
    let baseRef: string | undefined;
    /*
    FNXC:ReviewInputBaseIdentity 2026-12-12-00:55 (RUFU-734):
    The review-bound base authority. `task.baseBranch` first (matching `resolveTaskMergeTarget`'s
    precedence in core), else the project's configured integration branch from settings/origin-HEAD.
    Without this the descendant rule underneath defaults to the literal "main", and a project whose
    integration branch is not main measures its review input against a different ref than its merge
    door — the two-base fingerprint defect RUFU-734 closes. Workspace cards keep `undefined`: their
    per-repository proof resolves each member's own base.
    */
    let reviewIntegrationBranch: string | undefined;
    if (task.workspaceWorktrees === undefined) {
      try {
        reviewIntegrationBranch = task.baseBranch?.trim()
          || await resolveIntegrationBranch(deps.rootDir, settings as unknown as Record<string, unknown>);
      } catch {
        reviewIntegrationBranch = undefined;
      }
    }
    /*
    FNXC:ReviewInputProofBase 2026-12-13-12:58 (RUFU-1066):
    `baseRef` keeps the authority's full contract for its SCOPING uses (shortstat prompt context, the
    recapture classification's ancestor probe). The provenance is held beside it so the post-review
    RECATURE probe below can refuse a `head-fallback` base: a recaptured fingerprint is a content proof
    like any other, and RUFU-342's rescued invariant is that a proof is never measured from one arbitrary
    commit the reviewer never saw. Scoping behaviour is byte-identical (the fallback stays reachable).
    */
    let baseProvenance: DiffBaseProvenance | undefined;
    const baseRefOptions = {
      baseCommitSha: diffBaseCommitSha,
      ...(reviewIntegrationBranch !== undefined ? { integrationBranch: reviewIntegrationBranch } : {}),
    };
    try {
      const resolvedBase = await resolveDiffBaseRefWithProvenance(worktreePath, baseRefOptions);
      baseRef = resolvedBase.base;
      baseProvenance = resolvedBase.provenance;
    } catch {
      // The content-proof resolver below reports the fail-closed diagnostic when this step binds content.
    }
    /*
    FNXC:ReviewInputProof 2026-11-10-23:31 (RUFU-521):
    A singular card's review identity is its OWN branch's delivery, not whatever commit its checkout
    happens to be parked on, so every fingerprint this lane computes is branch-targeted. A workspace
    card keeps `undefined` and therefore today's HEAD path byte-for-byte — its per-repository proof is
    computed per member in `workspace-review-evidence.ts`, which already targets `entry.branch`.
    */
    const reviewTargetBranch = task.workspaceWorktrees === undefined ? task.branch ?? undefined : undefined;
    /*
    Drift is named on the card when the checkout and the branch disagree, because a reclaimed detached
    checkout is otherwise silent: the proof will correctly describe branch content while the reviewer
    session browses a different tree. Observation only — no lifecycle state, and reclaim policy itself
    is deliberately untouched (operator-locked).
    */
    const reportReviewTargetDrift = (detail: { branchRef: string; branchTipSha: string; headSha: string }) => {
      void deps.store.logEntry(
        task.id,
        `[pre-merge] ${workflowStep.name} review input is measured against the task branch ${detail.branchRef} (${detail.branchTipSha.slice(0, 10)}), while this checkout is detached on ${detail.headSha.slice(0, 10)}.`,
        undefined,
        deps.getRunContextFor(task.id),
      ).catch(() => undefined);
    };
    if (isContentBindingStep && task.workspaceWorktrees === undefined) {
      const suppliedFingerprint = stepOptions?.reviewInputFingerprint?.trim();
      const proof = suppliedFingerprint
        ? { kind: "fingerprint" as const, fingerprint: suppliedFingerprint }
        : await resolveContentReviewInputProof(worktreePath, diffBaseCommitSha, reviewTargetBranch, reportReviewTargetDrift, {
            ...(reviewIntegrationBranch !== undefined ? { integrationBranch: reviewIntegrationBranch } : {}),
          });
      if (proof.kind === "unprovable") {
        const diagnostic = `${workflowStep.name} review input is unprovable (${proof.reason}); reviewer dispatch refused.`;
        await deps.store.logEntry(
          task.id,
          `[pre-merge] ${diagnostic}`,
          undefined,
          deps.getRunContextFor(task.id),
        );
        /*
        FNXC:ReviewInputProofReason 2026-12-08-18:00 (RUFU-857):
        Emit site A (direct/legacy producer). The refusal keeps the class marker as its failure
        value AND names the cause as the closed-enum reason, so the graph result writers can persist
        it as a queryable field on the step result instead of the reason living only in the log
        sentence above (RUFU-281: five weeks stuck, cause recoverable from no durable surface).
        The diagnostic sentence, log call, and failure value are deliberately unchanged.
        */
        return { success: false, error: diagnostic, failureValue: "review-input-unprovable", reviewInputProofReason: proof.reason };
      }
      reviewInputFingerprint = proof.fingerprint;
      reviewInputBaseSha = proof.baseSha;
    } else if (baseRef) {
      try {
        // Same target rule as the content-binding lane above, so dispatch-time and post-review
        // identities of one card can never disagree about which ref they measured. FNXC:ReviewInputBaseIdentity
        // 2026-12-12-00:55 (RUFU-734): probed directly (not via the compute helpers) so the measured base
        // travels with the fingerprint onto the row.
        if (workflowStepMetadata.reviewKind === "code") {
          const probe = await probeSingularReviewDiffFingerprint({
            worktreePath,
            recordedBaseCommitSha: diffBaseCommitSha,
            branchRef: reviewTargetBranch,
            ...(reviewIntegrationBranch !== undefined ? { integrationBranch: reviewIntegrationBranch } : {}),
          });
          if (probe.state === "empty") reviewInputFingerprint = EMPTY_REVIEW_DIFF_FINGERPRINT;
          else if (probe.state === "fingerprint") reviewInputFingerprint = probe.fingerprint;
          if (probe.state !== "unavailable") reviewInputBaseSha = probe.baseSha;
        } else if (isReviewTypeWorkflowStep) {
          const probe = await probeSingularReviewDiffFingerprint({
            worktreePath,
            recordedBaseCommitSha: diffBaseCommitSha,
            branchRef: reviewTargetBranch,
            ...(reviewIntegrationBranch !== undefined ? { integrationBranch: reviewIntegrationBranch } : {}),
          });
          if (probe.state === "fingerprint") reviewInputFingerprint = probe.fingerprint;
          if (probe.state !== "unavailable") reviewInputBaseSha = probe.baseSha;
        }
      } catch {
        // Non-content review fingerprints remain best-effort; content-binding singular steps fail above.
      }
    }
    if (baseRef) {
      try {
        const { stdout } = await execAsync(`git diff --shortstat ${baseRef}..HEAD`, {
          cwd: worktreePath,
          encoding: "utf-8",
        });
        diffShortstat = stdout.trim() || undefined;
      } catch {
        // Shortstat is prompt context only and must never suppress an already-captured proof.
      }
    }
    if (isReviewTypeWorkflowStep) {
      try {
        const { stdout } = await execAsync("git rev-parse HEAD", {
          cwd: worktreePath,
          encoding: "utf-8",
        });
        reviewedCommitSha = stdout.trim() || undefined;
      } catch {
        // best-effort — a missing anchor must not disturb the review fingerprint or prompt
      }
    }

    const MAX_SCOPE_FILES = 100;
    const scopeFileBlock = scopedFiles.length === 0
      ? "(no modified files detected for this task — review the worktree directly, but do NOT browse unrelated files)"
      : scopedFiles.length > MAX_SCOPE_FILES
        ? `${scopedFiles.slice(0, MAX_SCOPE_FILES).map((f: string) => `- ${f}`).join("\n")}\n- ... (${scopedFiles.length - MAX_SCOPE_FILES} more files truncated)`
        : scopedFiles.map((f: string) => `- ${f}`).join("\n");

    /*
     * FNXC:PlanReviewScope 2026-06-29-00:57:
     * Plan Review validates the planned PROMPT.md before execution. It must not
     * inherit the generic workflow-step diff scope, because dirty worktrees or
     * unrelated local commits can make a plan-only gate reject implementation
     * state and loop back to triage after the planner already approved the spec.
     */
    const approvedContractBlock = isReviewTypeWorkflowStep && !isPlanReviewStep
      ? `

Approved Task Contract:
- PROMPT.md is the authoritative current contract for this review. It includes any approved planning revisions and scope decisions.
- The Task Description is historical input only. Do not enforce superseded requirements from the original Task Description when they conflict with PROMPT.md.
- Do not request behavior that PROMPT.md explicitly defers, excludes, or forbids. Review the implementation against the approved contract reproduced below.
- Scope exclusions do not waive security, correctness, or data-integrity defects in the approved implementation.

--- BEGIN APPROVED PROMPT.md ---
${workflowReviewSpecText}
--- END APPROVED PROMPT.md ---`
      : "";
    /*
    FNXC:CodeReviewCompleteness 2026-08-04-00:20 (FN-8768 / #3327; restored 2026-08-15-22:15 after the
    wave-18 executor.ts shell-ification regressed this block to its pre-FN-8768 wording):
    The modified-file list is a starting scope, not a read prohibition — reviewers may read callers,
    helpers, and tests needed to validate the change, while unrelated pre-existing issues stay out of
    scope. Plan Review appends the convergence primer so repeat attempts stop re-raising settled blockers.
    */
    const scopeBlock = isPlanReviewStep
      ? `Plan Review Scope:
- Review the task plan artifact (PROMPT.md), reproduced verbatim below, and task metadata only.
- The plan is embedded in this prompt — do NOT go looking for a PROMPT.md file in the worktree; it lives at the project root (\`.fusion/tasks/${task.id}/PROMPT.md\`), outside this worktree, so review the embedded copy.
- Do NOT judge current implementation diffs, uncommitted worktree changes, or unrelated repository changes.
- If the plan is internally consistent, complete, scoped, and verifiable, approve even when the worktree contains unrelated changes from another task.

--- BEGIN PROMPT.md ---
${planReviewSpecText}
--- END PROMPT.md ---${planReviewConvergenceContext ? `\n\n${planReviewConvergenceContext}` : ""}${planReviewEnvironmentCapabilitiesBlock ? `\n\n${planReviewEnvironmentCapabilitiesBlock}` : ""}`
      : `Diff Scope (files changed by THIS task vs base):
${scopeFileBlock}${diffShortstat ? `\nDiff stat: ${diffShortstat}` : ""}

CRITICAL SCOPING RULES — read before doing anything else:
- The modified-file list is the starting point and primary reporting scope, not a prohibition on reading code required to validate the change.
- Read necessary callers, selectors, shared helpers, consumers, and tests outside that list when they establish production reachability, invariant coverage, or API/UI parity. Do not report unrelated pre-existing issues.
- If NONE of the modified files are relevant to your review category, confirm that from the list and fast-bail without broad repository exploration.
- Keep adjacent reads bounded to the changed behavior and its immediate production/test chain so the review finishes within its wall-clock budget.${approvedContractBlock}`;

    /*
     * FNXC:PlanReviewArtifactIdentity 2026-11-30-07:18 (RUFU-954, rule transplanted from STAS-400):
     * The same expression the reviewer was shown is what gets hashed. The prompt embeds
     * `planReviewSpecText`, which the line above assigns from `workflowReviewSpecText`, so this hash is
     * provably over the reviewed bytes rather than a re-read that could drift.
     *
     * The digest goes to a DISTINCT field, `planReviewArtifactFingerprint`, because the DURABLE copy of that
     * name is the only plan identity the billing rule may read: both step-row writers
     * (`workflows/workflow-graph-executor.ts:1614` and `:3065`) persist `reviewInputFingerprint` only when
     * `requiresContentReviewProof` is true, and that predicate is `workflowStepId === "code-review" ||
     * reviewKind === "code"`, so a plan-domain row can never carry a content proof. Every consumer that would
     * misread a plan digest as a diff digest - `bindsContent`, the stale-content reroute, the remediation-claim
     * episode digest, and the convergence ladder's repeated-unchanged-input rung - reads the ROW, so the gate is
     * what keeps them honest, not the absence of an in-memory value. `computeSpecFingerprint`
     * (healing/deterministic-spec-rejection.ts) was rejected as the authority because it does not strip the two
     * deterministically injected sections, so a byte the pipeline's own hygiene pass wrote would spend one of
     * the card's turns.
     *
     * FNXC:ReviewInputReuse 2026-11-30-07:18 (RUFU-954): the digest is ALSO still mirrored into the in-memory
     * `reviewInputFingerprint`, and dropping that mirror is a regression, not a hardening. It is the key
     * `findReusableReviewResult` compares, which returns early on an undefined key; without the mirror a
     * plan-review outcome carries no input identity at all and the reuse contract pinned by
     * `review-unchanged-tree-loop.test.ts` (one dispatch for identical authoritative input, a fresh dispatch
     * once it changes) silently degrades to "never reuse". Measured: removing the mirror failed 2 assertions in
     * that file with everything else green. The billing rule added by this card never reads that field - it
     * reads `planReviewArtifactFingerprint` off the row - so the mirror is inert for billing either way.
     */
    if (isPlanReviewStep && workflowReviewSpecText.trim()) {
      planReviewArtifactFingerprint = computePlanApprovalFingerprint(workflowReviewSpecText);
      reviewInputFingerprint = planReviewArtifactFingerprint;
    }
    const changeSummaryBlock = workflowStepMetadata.reviewKind === "code"
      ? await buildCodeReviewChangeSummaryBlock(latestTaskForUserComments, sameGateStepId, worktreePath)
      : undefined;
    const reviewConvergenceContext = workflowStepMetadata.reviewKind === "code"
      ? buildReviewConvergenceContext(latestTaskForUserComments, {
        revisionKey: sameGateStepId,
        reviewKind: "code",
        ...(changeSummaryBlock ? { changeSummaryBlock } : {}),
      })
      : "";
    const workflowStepUserComments = selectUserCommentsForAgentContext(latestTaskForUserComments, { limit: null });
    const workflowStepUserCommentSection = buildUserCommentsPromptSection(workflowStepUserComments);

    /*
     * FNXC:AgentSteering 2026-06-30-14:08:
     * Prompt/custom workflow-step reviewers, including Browser Verification agents, do not call reviewStep. They still gate quality, so their system prompt must carry the same canonical uncapped user comments plus legacy steering selected from a fresh task snapshot.
     */

    // (KTD-6) Verdict-contract reconciliation. Skill-native plan/work steps keep
    // their own output contract, while prompt steps whose durable optional-group
    // result reaches merge admission must author a structured verdict.
    const requireVerdict = resolveWorkflowStepVerdictRequirement({
      gateMode: workflowStep.gateMode,
      skillName: workflowStep.skillName,
      summaryTarget: (workflowStep as WorkflowStep & { summaryTarget?: string }).summaryTarget,
      optionalGroupId,
    });
    const reviewFindingsContract = workflowStepMetadata.reviewKind === "plan" || workflowStepMetadata.reviewKind === "code";
    /*
     * FNXC:ReviewSeverityGate 2026-08-10-17:33:
     * Severity is now the gate input, not decoration — state the threshold in the prompt so the reviewer
     * knows which classifications actually block. Telling it the exact rule is what makes the
     * classification honest; when severity had no stated consequence, reviewers marked everything
     * blocking and every nit forced a remediation round.
     *
     * `settings` here is the RAW project map: the graph run loads it via `store.getSettings()` and never
     * merges per-workflow values (see execute-workflow-graph.ts). Reading the threshold off it directly
     * would silently ignore an operator's Workflow Editor override and always use the built-in default.
     * Merge the per-task effective workflow settings first, exactly as the remediation path does — the
     * merge is scoped to review-kind nodes so non-review steps pay nothing.
     */
    const resolvedReviewSettings = reviewFindingsContract
      ? await mergeEffectiveSettingsWithProvenance(deps.store, task, settings)
      : undefined;
    const reviewBlockingSeverity = reviewFindingsContract
      ? resolveReviewBlockingSeverity({
        reviewKind: workflowStepMetadata.reviewKind as WorkflowReviewKind,
        workflowSettings: resolvedReviewSettings?.settings as unknown as Record<string, unknown>,
        storedWorkflowSettingKeys: resolvedReviewSettings?.storedKeys,
        nodeBlockingSeverity: workflowStep.blockingSeverity,
      })
      : undefined;
    /*
    FNXC:ReviewInputReuse 2026-08-28-07:48:
    Review-kind nodes are content-addressed by the authoritative plan or Git diff fingerprint. Reuse
    the current non-superseded terminal result when that input is unchanged; another model dispatch
    cannot observe new work and only creates a review loop. Reapply the live severity gate so legacy
    finding-less REVISE results inherit the current non-blocking contract.

    FNXC:ReviewInputReuse 2026-08-28-09:29:
    A workspace Code Review's confirmed repository-scope revision is part of its input identity.
    Identical bytes under a changed scope require a fresh review because the prior result did not
    inspect the current repository set.

    FNXC:ReviewInputReuse 2026-08-28-09:40:
    Fresh model results must return the captured scope revision with their diff fingerprint. The
    graph writer persists only returned review identity, so omitting the revision made two later
    undefined revisions compare equal and allowed stale evidence reuse after a scope change.
    */
    const repositoryScopeRevision = workflowStepMetadata.reviewKind === "code"
      ? latestTaskForUserComments.repositoryScope?.revision
      : undefined;
    const refuseUncommittedApproval = async (): Promise<WorkflowStepOutcome | undefined> => {
      if (workflowStep.phase === "post-merge" || !isReviewTypeWorkflowStep || isPlanReviewStep) return undefined;
      // The caller supplies the repository checkout for both singular and per-repository reviews.
      const checkout = await probeReviewCheckout(worktreePath);
      if (checkout.state === "clean") return undefined;
      const notes = checkout.state === "dirty"
        ? `Review approval refused: uncommitted source changes in ${worktreePath}: ${checkout.paths.map((path) => JSON.stringify(path)).join(", ")}. Commit the reviewed fixes on the task branch, verify the committed diff, and rerun review.`
        : `Review approval refused: could not verify the source checkout is clean at ${worktreePath}. Restore access to the task checkout and rerun review; approval must cover committed content.`;
      return {
        success: false, revisionRequested: true, verdict: "REVISE", output: notes, notes,
        findings: [{ id: "review-checkout-not-committed", title: "Review source is not proven committed", body: notes, severity: "critical", resolution: "open" }],
        ...(reviewInputFingerprint ? { reviewInputFingerprint } : {}),
        ...(reviewInputBaseSha ? { reviewInputBaseSha } : {}),
        ...(reviewedCommitSha ? { reviewedCommitSha } : {}),
        ...(repositoryScopeRevision !== undefined ? { repositoryScopeRevision } : {}),
      };
    };
    /*
    FNXC:ReviewEmptyContent 2026-08-28-13:14:
    A singular task explicitly confirmed with noCommitsExpected=true has no content for Code Review,
    so dispatching a reviewer can only manufacture a REVISE loop. Resolve that exact, fail-closed
    contract as passed; prompt-derived eligibility is intentionally insufficient because merge
    admission honors only the durable field. A passed result satisfies the empty-merge required-gate
    check and stays on the review success edge, avoiding the remediation node's WIP crossing. The
    empty-merge finalization guards remain authoritative and may still refuse completion.
    */
    if (workflowStep.phase !== "post-merge" && workflowStepMetadata.reviewKind === "code"
      && reviewInputFingerprint === EMPTY_REVIEW_DIFF_FINGERPRINT
      && latestTaskForUserComments.workspaceWorktrees === undefined
      && latestTaskForUserComments.noCommitsExpected === true) {
      const refusal = await refuseUncommittedApproval();
      if (refusal) return refusal;
      const notes = "Code Review is not applicable because this task explicitly expects no commits and its review diff is empty.";
      await deps.store.logEntry(
        task.id,
        `[pre-merge] ${workflowStep.name} passed without reviewer dispatch: ${notes}`,
      );
      return {
        success: true,
        output: notes,
        verdict: "APPROVE",
        notes,
        reviewInputFingerprint,
        ...(reviewInputBaseSha ? { reviewInputBaseSha } : {}),
        ...(reviewedCommitSha ? { reviewedCommitSha } : {}),
        ...(repositoryScopeRevision !== undefined ? { repositoryScopeRevision } : {}),
      };
    }
    // FNXC:ReviewRecovery 2026-10-04-02:24: Hosted evidence changes independently of the landed diff; post-merge gates must inspect it again.
    /*
    FNXC:ReviewInputBaseIdentity 2026-12-12-00:55 (RUFU-734):
    Dispatch-lane drift observation: when this dispatch measured the review input from a DIFFERENT base
    than the one frozen with the card's latest content-review approval, the two lanes no longer agree on
    the starting point — emit the bounded defect signal (deduped audit row + History line) instead of
    letting the disagreement surface later as a human-facing merge blocker. Best-effort; the store passed
    is the real TaskStore, whose logEntryOnce seam dedupes the History half across restarts.
    */
    if (reviewInputBaseSha && task.workspaceWorktrees === undefined) {
      const recordedRows = latestTaskForUserComments.workflowStepResults ?? [];
      for (let i = recordedRows.length - 1; i >= 0; i--) {
        const recorded = recordedRows[i];
        if (recorded.reviewInputBaseSha && (recorded.reviewKind === "code" || recorded.reviewInputFingerprint !== undefined)) {
          if (recorded.reviewInputBaseSha !== reviewInputBaseSha) {
            emitReviewInputBaseDrift({
              store: deps.store,
              taskId: task.id,
              ...(recorded.workflowStepId ? { workflowStepId: recorded.workflowStepId } : {}),
              recordedBaseSha: recorded.reviewInputBaseSha,
              resolvedBaseSha: reviewInputBaseSha,
            });
          }
          break;
        }
      }
    }
    const reusableReviewResult = workflowStep.phase !== "post-merge" && reviewFindingsContract
      ? findReusableReviewResult(
          latestTaskForUserComments,
          sameGateStepId,
          reviewInputFingerprint,
          repositoryScopeRevision,
        )
      : undefined;
    if (reusableReviewResult?.verdict) {
      const gated = reviewBlockingSeverity
        ? applyReviewSeverityGate({
          verdict: reusableReviewResult.verdict,
          findings: reusableReviewResult.findings,
          threshold: reviewBlockingSeverity,
        })
        : undefined;
      const effectiveVerdict = (gated?.verdict ?? reusableReviewResult.verdict) as NonNullable<WorkflowStepOutcome["verdict"]>;
      if (effectiveVerdict === "APPROVE" || effectiveVerdict === "APPROVE_WITH_NOTES") {
        const refusal = await refuseUncommittedApproval();
        if (refusal) return refusal;
      }
      await deps.store.logEntry(
        task.id,
        `[pre-merge] ${workflowStep.name} reused the recorded result for unchanged review input ${reviewInputFingerprint}`,
      );
      const storedReusedNotes = reusableReviewResult.notes?.trim() || reusableReviewResult.output?.trim() || "";
      const reusedNotes = storedReusedNotes || workflowStepVerdictNoNotesNotice(effectiveVerdict, "reused-empty");
      const reusedOutput = reusableReviewResult.output?.trim() || reusedNotes;
      return {
        success: effectiveVerdict !== "REVISE",
        revisionRequested: effectiveVerdict === "REVISE",
        output: reusedOutput,
        verdict: effectiveVerdict,
        notes: reusedNotes,
        ...(reusableReviewResult.findings ? { findings: reusableReviewResult.findings } : {}),
        reviewInputFingerprint,
        ...(reviewInputBaseSha ? { reviewInputBaseSha } : {}),
        ...(reviewedCommitSha ? { reviewedCommitSha } : {}),
        ...(repositoryScopeRevision !== undefined ? { repositoryScopeRevision } : {}),
        ...(reusableReviewResult.supersededFindingSourceWorkflowStepId && reusableReviewResult.supersededFindingIds
          ? {
            supersededFindingSourceWorkflowStepId: reusableReviewResult.supersededFindingSourceWorkflowStepId,
            supersededFindingIds: reusableReviewResult.supersededFindingIds,
          }
          : {}),
      };
    }
    /*
     * FNXC:WorkflowReviewFindings 2026-08-11-19:39:
     * Prior open findings make cross-lane supersession an explicit reviewer claim rather than a
     * commit-timestamp inference, so receipts cannot be mistaken for new executor work.
     */
    const priorFindings = reviewFindingsContract
      ? (latestTaskForUserComments.workflowStepResults ?? []).flatMap((result) => result.workflowStepId === sameGateStepId
        ? []
        : (result.findings ?? []).filter(isOpenWorkflowReviewFinding).map((finding) => ({ finding, result })))
        .slice(0, MAX_WORKFLOW_REVIEW_FINDINGS)
      : [];
    const priorFindingsBlock = priorFindings.length > 0
      ? `\n\n  ## Prior Findings In This Review Pass\n\n${priorFindings.map(({ finding, result }) => `- [${result.workflowStepId}] ${finding.id} — [${finding.severity ?? "unclassified"}] ${finding.title}${finding.filePath ? ` (${finding.filePath}${finding.line ? `:${finding.line}` : ""})` : ""}`).join("\n")}`
      : "";
    const blockingSeverityRule = reviewBlockingSeverity === undefined || reviewBlockingSeverity === "any"
      ? ""
      : reviewBlockingSeverity === "critical"
        ? "\n  - REVISE requires at least one `critical` (P0) finding. A REVISE without one is recorded as APPROVE_WITH_NOTES and its findings are handed to the implementer without another review round."
        : "\n  - REVISE requires at least one `critical` (P0) or `high` (P1) finding. A REVISE without one is recorded as APPROVE_WITH_NOTES and its findings are handed to the implementer without another review round.";
    /*
    FNXC:ReviewVerdictContract 2026-08-26-11:04:
    Three defects in how the verdict was ASKED FOR, all found by auditing a real off-format review.
    This block is the last thing in the system prompt, which is the strongest position — so what it
    says last matters most.

    1. Its final sentence used to read "Backward compat fallback: if JSON is unavailable, you may
       still begin output with REQUEST REVISION". The closing words of the entire prompt granted
       permission to skip the format, and "if JSON is unavailable" implied it sometimes is — it never
       is. An imperative followed by a dispensation is a preference. The path still exists (the prose
       parser matches a leading REQUEST REVISION) but is now stated as degraded, not alternative.

    2. It forbade markdown fences while the parser scans fenced blocks FIRST. That made "compliant"
       narrower than "parseable" for no benefit, and penalised a habit most models have.

    3. It offered APPROVE / APPROVE_WITH_NOTES / REVISE and no legal way to say "I cannot see the
       change". Measured on a real multi-repo card: the reviewer was told no files had changed (a
       wrong diff base, fixed separately), found nothing, and NONE of the three values described its
       situation — approving would have been a lie, so it wrote prose instead, which the gate then
       swallowed. The model did not go off-format by accident; it was asked to choose from a list
       that did not contain its answer. That case now maps explicitly onto REVISE.

    A new UNAVAILABLE enum value would model it better, but `WorkflowStepVerdict` has no such member
    and adding one reaches the parser, step results, merge admission and the dashboard — out of
    proportion to a prompt repair, so the honest case is expressed with the values that already exist.
    */
    // FNXC:PostMergeUnrelatedFailures 2026-10-06-22:45: Post-merge REVISE must name why it blocks; the parse boundary downgrades any other REVISE.
    const postMergeBlockingRule = workflowStep.phase === "post-merge"
      ? "\n  - A REVISE MUST include \"blockingReason\": \"task-regression\" when a failure is attributable to this task's landed change, or \"evidence-pending\" when the required post-landing run is still in progress. Failing tests or lanes unrelated to this task, cancelled lanes, absent artifacts, and unknown attribution never block: return APPROVE_WITH_NOTES and record them in notes. A REVISE without one of those two reasons is recorded as APPROVE_WITH_NOTES."
      : "";
    const verdictBlock = requireVerdict
      ? `

  ## Feedback Format

  When your review is complete, your final line MUST be a single JSON object (a \`\`\`json fence around it is also accepted):

  ${reviewFindingsContract
    ? "{\"verdict\":\"APPROVE|APPROVE_WITH_NOTES|REVISE\",\"notes\":\"...\",\"findings\":[{\"id\":\"stable-id\",\"title\":\"concise issue\",\"body\":\"actionable detail\",\"filePath\":\"optional/path\",\"line\":1,\"severity\":\"low|medium|high|critical\",\"resolution\":\"open|resolved-in-review|superseded\"}],\"supersededFindingSourceWorkflowStepId\":\"prior-review-step-id\",\"supersededFindingIds\":[\"prior-finding-id\"]}"
    : "{\"verdict\":\"APPROVE|APPROVE_WITH_NOTES|REVISE\",\"notes\":\"...\"}"}

  Rules:
  - Output exactly one trailing JSON object and stop.
  - verdict must be exactly APPROVE, APPROVE_WITH_NOTES, or REVISE.
  - notes MUST contain one to three non-empty sentences naming what was checked and why the verdict was reached. An empty notes string is a protocol violation.
  - For out-of-scope fast-bail responses, use: {"verdict":"APPROVE","notes":"I checked the diff scope and found no UI file changes, so this review is out of scope."}
  - If you CANNOT SEE the change you were asked to review — the described files appear absent, or the scope you were given looks empty when work was expected — that is NOT an approval and NOT out-of-scope. Return REVISE and state plainly in notes what you looked for and where. Never describe that situation in prose alone: a response with no verdict cannot be acted on and is treated as a failed review.${reviewFindingsContract ? "\n  - Every finding MUST carry a `severity`. Put each blocking issue in `findings` — prose in `notes` alone does not block.\n  - Omit resolution (or use open) for work still needed; use resolved-in-review only for an issue you fixed in this session.\n  - supersededFindingIds may list only IDs from one named Prior Findings result that you re-verified no longer apply; include that result’s workflow step ID in supersededFindingSourceWorkflowStepId; never list your own findings." : ""}${blockingSeverityRule}${postMergeBlockingRule}

  If you cannot produce the object above for any reason, begin your entire response with the line REQUEST REVISION so it can still be read as a revision request. This is a degraded path, not an alternative: every review is expected to end with the JSON object.`
      : `

  ## Output Format

  Follow the skill's own output conventions. You are NOT required to end with a
  verdict JSON object — this step does not gate merge. If you need to ask the user
  a question, emit a single ===FUSION_AWAIT_INPUT=== block and stop (see the
  workflow-step conventions in your instructions).`;

    const inlineFixBlock = allowReviewerInlineFixes
      ? `

  ## Same-Session Fix Policy

  This review-type node may fix issues it finds before returning a final verdict.
  - If you find an in-scope issue you can fix safely, edit the relevant files in this same session, run the smallest relevant verification, commit all reviewed implementation changes on the assigned task branch, and only then return APPROVE or APPROVE_WITH_NOTES. Inspect git status including staged, unstaged, and untracked source files; an uncommitted fix is not delivered. Never commit in the main checkout. Plan Review uses the prompt writer instead of a code commit.
  - Return REVISE only when the issue is still present, cannot be safely fixed in this reviewer session, needs broader executor remediation, or needs user input.
  - Plan Review may use fn_task_prompt_write to replace the task's PROMPT.md with the complete revised plan. Do not implement product code from Plan Review.
  - Code Review and Browser Verification may fix implementation issues inside the assigned task worktree. Report each self-fixed issue as a finding with resolution resolved-in-review; list a fixed prior-lane finding in supersededFindingIds.
  - After any inline edit, treat your own change as untrusted: re-read the fresh diff, restart the mandatory review procedure from its requirements ledger and production-reachability checks, and rerun the smallest relevant verification. Never approve solely because the local fix compiles or its narrow test passes.`
      : "";

    /*
    FNXC:TaskOutputLanguage 2026-08-19-16:34:
    Graph dispatch supplies a start-time target so input-mode detection survives task edits between
    nodes. Direct workflow-step callers retain the live resolver for backward compatibility.
    */
    const systemPrompt = `You are a workflow step agent executing: ${workflowStep.name}

  Task Context:
  - Task ID: ${task.id}
  - Task Description: ${task.description}
  - Worktree: ${worktreePath}

  ${scopeBlock}${reviewConvergenceContext ? `\n\n${reviewConvergenceContext}` : ""}${workflowStepUserCommentSection ? `\n\n${workflowStepUserCommentSection}` : ""}${priorFindingsBlock}

  Your role:
  - Execute this workflow step exactly as scoped.
  - Report only what changes the delivered result. Do NOT report nits — wording, formatting, naming or ordering preferences, internal numbering/cross-reference mismatches that do not change what gets built, or detail any reasonable implementation choice would satisfy. Omit them entirely rather than filing them as low-severity findings.
  - Assume the implementer is a competent engineer who resolves local detail correctly without being told.
  - Keep feedback actionable and directly tied to evidence in files/outputs.
  - Finding nothing is a valid and common outcome. Do not manufacture findings to justify the review.

  Your Instructions:
  ${workflowStep.prompt}

  ## Task Output Language
  ${stepOptions?.outputLanguage?.instruction ?? resolveTaskOutputLanguage(settings, task.description).instruction}
  Apply this only to human-readable task-facing output; do not translate this operator-authored workflow prompt, verdict tokens, JSON, identifiers, tools, or schema fields.

  You have access to the file system to review changes.${inlineFixBlock}${verdictBlock}`;

    /*
     * FNXC:WorkflowAgentRouting 2026-08-07-04:45:
     * The graph admission fence chooses the permanent identity before this
     * session exists. Resolve that exact agent for its model, skills, audit,
     * and log attribution; never fall back to task ownership after routing.
     *
     * FNXC:WorkflowAgentRouting 2026-08-15-23:41:
     * Wave-18 peel #3317 dropped this threading. FN-9108 restores the
     * FN-8764/FN-8821 routed-principal contract and regression coverage.
     */
    const workflowPrincipal = stepOptions?.principalAgentId
      ? await deps.getAuthoritativeAssignedAgent(stepOptions.principalAgentId)
      : undefined;
    if (stepOptions?.principalAgentId && !workflowPrincipal) {
      throw new Error(`workflow-principal-unavailable:${stepOptions.principalAgentId}`);
    }
    const sessionTask = workflowPrincipal
      ? { ...task, assignedAgentId: workflowPrincipal.id }
      : task;
    const agentLogger = new AgentLogger({
      store: deps.store,
      taskId: task.id,
      agent: "reviewer",
      persistAgentToolOutput: settings.persistAgentToolOutput,
      // Review-in-executor sessions are task-scoped ephemeral workers.
      persistAgentThinkingLog: resolvePersistAgentThinkingLog(settings, { ephemeral: true }),
      onAgentText: (taskId, delta) => {
        deps.options.onAgentText?.(taskId, delta);
      },
      onAgentTool: (taskId, toolName, detail) => {
        deps.options.onAgentTool?.(taskId, toolName, detail);
      },
    });
    // FNXC:CommandCenterActivity 2026-08-15-22:15: FN-8868 usage telemetry (restored post-wave-18).
    attachAgentUsageTelemetry(agentLogger, { store: deps.store, agentId: sessionTask.assignedAgentId ?? null, taskId: task.id, nodeId: task.effectiveNodeId ?? task.nodeId ?? null, lane: "executor" });

    // Determine primary model and an explicit fallback. Review-type workflow
    // steps use the validator lane; ordinary workflow prompts use the executor
    // lane. A complete per-step override remains authoritative for either lane.
    // FNXC:ModelResolution 2026-06-25-12:00: FN-7039 requires ordinary workflow
    // steps to inherit project execution-lane model settings before defaults.
    // Review gates are independent validation surfaces and must not silently use
    // the same implementation model merely because they execute in this method.
    const assignedRuntimeConfig = workflowPrincipal?.runtimeConfig
      ?? await deps.getAssignedAgentRuntimeConfig(task.assignedAgentId);
    const laneModel = isReviewTypeWorkflowStep
      ? resolveValidatorSessionModel(
          task.validatorModelProvider,
          task.validatorModelId,
          settings,
          assignedRuntimeConfig,
          task.validatorCredentialInstanceId,
        )
      : resolveExecutorSessionModel(
          task.modelProvider,
          task.modelId,
          settings,
          assignedRuntimeConfig,
          task.credentialInstanceId,
        );
    const useOverride = !!(workflowStep.modelProvider && workflowStep.modelId);
    const primaryProvider = useOverride ? workflowStep.modelProvider : laneModel.provider;
    const primaryModelId = useOverride ? workflowStep.modelId : laneModel.modelId;
    // FNXC:ProviderAuth 2026-08-01-08:39: A workflow-step model override has no paired instance selection, so only the resolved primary task lane may carry its requested credential instance. Fallback attempts must retain their provider-default behavior rather than inheriting a primary-provider identity.
    const primaryCredentialInstanceId = useOverride ? undefined : laneModel.credentialInstanceId;
    attachAgentUsageTelemetry(agentLogger, { store: deps.store, agentId: sessionTask.assignedAgentId ?? null, taskId: task.id, nodeId: task.effectiveNodeId ?? task.nodeId ?? null, model: primaryModelId ?? null, provider: primaryProvider ?? null, lane: "executor" });

    const workflowFallback = isReviewTypeWorkflowStep
      ? resolveValidatorFallbackModel(settings)
      : resolveExecutorFallbackModel(settings);
    const fallbackProvider = workflowFallback.provider?.trim();
    const fallbackModelId = workflowFallback.modelId?.trim();
    const fallback = fallbackProvider && fallbackModelId
      && (fallbackProvider !== primaryProvider || fallbackModelId !== primaryModelId)
      ? { ...workflowFallback, provider: fallbackProvider, modelId: fallbackModelId }
      : undefined;
    const fallbackSettingsHint = isReviewTypeWorkflowStep
      ? "settings.validatorFallbackProvider/validatorFallbackModelId or fallbackProvider/fallbackModelId"
      : "settings.executionFallbackProvider/executionFallbackModelId or fallbackProvider/fallbackModelId";
    const fallbackLaneLabel = isReviewTypeWorkflowStep ? "validator" : "executor";

    /*
    FNXC:WorkflowStepTimeoutLane 2026-11-19-05:38 (RUFU-684):
    The prompt-mode timeout was previously ONE project-wide number that the engine read inline, and the
    only durable record of a session that ran past it was a task-log line that log retention later deletes.
    The lane and the budget now come from one call into the code-owned vocabulary in
    `packages/core/src/workflows/workflow-step-timeout-lane.ts`, so the budget decision, the
    `task:workflow-step-timeout` audit row, and `scripts/workflow-step-timeout-census.mjs` cannot disagree
    about which lane a step belongs to -- a census script cannot import this executor, so an engine-only
    classifier would leave the measurement and the fix spelling the lanes differently by construction.

    FNXC:WorkflowStepTimeoutLane 2026-11-19-06:45 (RUFU-684):
    The budget is resolved from `effectiveReviewSettings`, NOT from the `settings` argument. Graph
    execution hands this method the raw project settings map, in which a workflow-owned key is absent
    (FNXC:WorkflowReviewers 2026-09-03-05:40 above records the same trap for `reviewerInlineFixes`), so
    reading the raw map would have made an operator's stored `workflowReviewStepTimeoutMs` unreachable and
    left the declaration default as the only reachable value. For a non-review step
    `effectiveReviewSettings` IS `settings`, so the non-review budget is untouched by this call.
    */
    const timeoutLaneInput: WorkflowPromptStepInput = {
      nodeId: workflowStep.id,
      stepId: effectiveWorkflowStepId,
      name: workflowStep.name,
      phase: workflowStep.phase,
      optionalGroupId,
      reviewKind: workflowStepMetadata.reviewKind,
      reviewCanFixInline: workflowStepMetadata.reviewCanFixInline,
    };
    const timeoutBudget = resolveWorkflowStepTimeoutBudget(effectiveReviewSettings, timeoutLaneInput);
    const timeoutLane = timeoutBudget.lane;
    const timeoutMs = timeoutBudget.timeoutMs;
    const dispatchLabel = stepOptions?.dispatchLabel?.trim() || undefined;

    /*
    FNXC:WorkflowStepModelMarker 2026-08-29-06:46:
    A workspace review constructs one session per repository, so its model markers must identify
    the inspected tree. A same-model secondary attempt adds no model-resolution value; dedupe
    identical markers within this workflow-step call while retaining a marker for a real configured
    fallback model change and its trigger.
    */
    let lastEmittedModelMarker: string | undefined;

    type AttemptTrigger = "timeout" | "malformed-output";
    type Attempt =
      | { kind: "primary" }
      | { kind: "configured-fallback"; trigger: AttemptTrigger }
      | { kind: "same-model-retry"; trigger: AttemptTrigger };
    const triggerLabel = (trigger: AttemptTrigger) => trigger === "timeout" ? "timeout" : "malformed output";
    const attemptLabel = (attempt: Attempt) => {
      if (attempt.kind === "configured-fallback") return "configured fallback";
      if (attempt.kind === "same-model-retry") return "same-model retry";
      return "primary";
    };

    /*
    FNXC:WorkflowStepTimeoutLane 2026-11-19-05:38 (RUFU-684):
    One durable row per timed-out prompt-mode session attempt. The row is what makes the class countable:
    task-log retention (1000 entries, overflow deleted) removed every historical timeout line this card was
    opened with, so the timeout RATE could not be recovered or trended at all.

    The emit is deliberately DETACHED -- a stalled audit sink may not delay the disposal of a session that
    has already overrun its budget, and the two-attempt fail-closed contract must not become a consumer of
    telemetry health. A live run context is preferred so the row correlates to the dispatch that spent the
    budget; when there is none (per-repository workspace reviews, resumed runs, non-run callers) the row
    still lands under a synthetic identity, because dropping it on the floor is the exact gap this event
    exists to close (precedents: RUFU-259 `task-comment-delivery`, FN-8600's synthetic `triage` run).
    */
    const emitStepTimeoutAudit = (attempt: Attempt): void => {
      const context = deps.getRunContextFor(task.id);
      void emitBoundedRunAudit(deps.store, {
        taskId: task.id,
        agentId: context?.agentId ?? WORKFLOW_STEP_TIMEOUT_AUDIT_AGENT_ID,
        runId: context?.runId
          ?? `workflow-step-timeout:${task.id}:${sameGateStepId}:${attempt.kind}`,
        domain: "database",
        mutationType: "task:workflow-step-timeout",
        target: task.id,
        metadata: {
          taskId: task.id,
          lane: timeoutLane,
          workflowStepId: sameGateStepId,
          attemptKind: attempt.kind,
          budgetMs: timeoutMs,
          phase: workflowStep.phase ?? WORKFLOW_STEP_TIMEOUT_PHASE_UNSPECIFIED,
          // Fixed two-value enum: a timed-out primary leaves one of the two documented attempts unspent;
          // a timed-out secondary spends the fail-closed bound. Neither value claims a session was created.
          outcome: attempt.kind === "primary" ? "attempt-remaining" : "budget-exhausted",
          ...(dispatchLabel ? { repoRelPath: dispatchLabel } : {}),
        },
      });
    };

    const runOnce = async (
      provider: string | undefined,
      modelId: string | undefined,
      attempt: Attempt,
    ): Promise<WorkflowStepOutcome> => {
      if (graphSignal?.aborted) return graphAbortedOutcome();
      /*
      FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267):
      Workflow step sessions (review gates, completion-summary nodes) rebuild this prompt for every step
      of every card, so the agent's memory bodies and rating summary inside it reset the provider prefix
      cache each time. Only the agent's config-time instructions and the language directive stay in the
      step's system prompt; the memory and rating halves ride the step request instead.
      */
      /*
      FNXC:AgentMemoryIdentity 2026-12-18-12:12 (RUFU-1178):
      The step session's memory principal resolves BEFORE the read: the routed workflow principal when
      the graph admission fence named one, else the card's authoritative assigned agent. The session's
      memory is its own card's agent, never a role-pool stranger (the pre-RUFU-1178 shape read the pool
      pick's memory with no write seam at all - a foreign read the agent could neither verify nor fix).
      */
      const workflowAgent = workflowPrincipal ?? await deps.getAuthoritativeAssignedAgent(task.assignedAgentId);
      const stepInstructionParts = await deps.resolveInstructionPartsForRole("executor", settings, workflowAgent ?? null);
      /*
      FNXC:OperatorLanguage 2026-09-16-13:05:
      RUFU PR review: workflow-step sessions (review gates, completion-summary nodes) author the
      task-log and verdict prose the operator reads, so the step prompt carries the same operator
      language directive the heartbeat and chat paths already apply. `"auto"`/unset emits nothing.
      */
      const stepOperatorLanguageDirective = buildOperatorLanguageDirective(settings);
      /*
      FNXC:PromptSectionTotality 2026-10-22-15:29 (RUFU-707):
      This line killed every prompt-bearing workflow step on a default-configured project. Measured on rtm3:
      plan-review rows reading `Plan Review failed before producing a verdict: Cannot read properties of
      undefined (reading 'trim') | at Array.filter | at runOnce (bin.js:296812:72) | at async
      executeWorkflowStep (bin.js:297392:26)` on 28 cards (KUBE-028 completedAt 15:06:05Z, 15 priorAttempts).
      `buildOperatorLanguageDirective` legitimately returns `string | undefined` — unset, empty, whitespace or
      `"auto"` all emit nothing — and `DEFAULT_PROJECT_SETTINGS.operatorLanguage` IS `"auto"`, so the shipped
      default was the crash value: an absent language directive is a supported configuration, not a missing
      value, and section composition must be total over it. Filter nullish sections with the canonical
      optional-chaining predicate already used in `execution/prompt-layers.ts`; the predicate only drops
      sections, so a configured language keeps its prompt bytes exactly (RUFU-267).
      Why `tsc` cannot catch this class: `resolveInstructionPartsForRole` is typed `AnyFn` in the executor deps
      bag, so the array literal widens to `any[]` and `.trim()` on a `string | undefined` element typechecks.
      The runtime predicate below is therefore the guard, pinned by
      `__tests__/workflow-step-operator-language-totality.test.ts`, the default-`"auto"` executor-lane case in
      `__tests__/executor-step-text-fidelity.test.ts` (RUFU-233 — the first test to reach this line at all),
      and ratcheted by `__tests__/prompt-composition-nullish-sites.test.ts`.
      */
      const stepSystemPrompt = buildSystemPromptWithInstructions(
        systemPrompt,
        [stepInstructionParts.configTime, stepOperatorLanguageDirective].filter((section) => section?.trim()).join("\n\n"),
      );
      /*
      FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267):
      The step session's system prompt is a constant now, so the card identity sentence it used to open
      with rides this request's tail together with the other per-card state (memory bodies, rating
      summary) that used to fork the serialized prompt between two cards.
      */
      const stepVolatileContext = buildRequestVolatileContext({
        identitySection: workflowStepTaskIdentityLine(task.id),
        memorySection: stepInstructionParts.memorySection,
        performanceFeedback: stepInstructionParts.performanceFeedback,
      });

      // Build skill selection context for workflow step session
      const skillContext = await buildSessionSkillContext({
        agentStore: deps.options.agentStore!,
        task: sessionTask,
        sessionPurpose: "executor",
        projectRootDir: deps.rootDir,
        pluginRunner: deps.options.pluginRunner,
      });

      // FNXC:AgentMemoryIdentity 2026-12-18-12:12 (RUFU-1178): `workflowAgent` is resolved above, before
      // the instruction-parts read, so the memory principal and the runtime hint share ONE identity.
      const workflowRuntimeHint = extractRuntimeHint(workflowAgent?.runtimeConfig);
      // Signal to skills running in this step (e.g. compound-engineering ce-plan /
      // ce-work) that they are inside a Fusion autonomous workflow step, NOT an
      // interactive Claude Code session. There is no synchronous blocking-question
      // tool here, so a skill must surface user questions via the await-input
      // convention (which the dashboard / task card renders) instead of calling
      // AskUserQuestion into the void. Scoped to the step session — the main
      // executor session deliberately does not carry it.
      // (U3) FUSION_HEADLESS=1 marks a genuinely-unattended run (LFG/pipeline) so
      // skills record assumptions and proceed instead of parking. Set ONLY when
      // the explicit `unattended` flag is true; absent on a board run.
      //
      // FNXC:NonInteractiveGit 2026-09-11-22:40 (RUFU-210): the non-interactive git floor is
      // applied at construction, immediately after the taskEnv/process.env spread. It only
      // writes GIT_* keys, so it is order-independent with the FUSION_HEADLESS strip below —
      // stripping can never resurrect a git key and the floor can never carry headless.
      const stepEnv: NodeJS.ProcessEnv = applyNonInteractiveGitEnv({
        ...(taskEnv ?? process.env),
        FUSION_WORKFLOW_STEP: "1",
      });
      // FNXC:WorkflowSteps 2026-06-21-06:30:
      // Default-safe invariant (KTD-3): a board run must NEVER be headless. Since
      // stepEnv spreads taskEnv/process.env, an inherited FUSION_HEADLESS (e.g. an
      // outer pipeline exported it) would otherwise leak in and silently skip user
      // questions. Set it ONLY on an explicit opt-in; strip any inherited value
      // otherwise so absence of the flag always yields a board run.
      if (unattended) {
        stepEnv.FUSION_HEADLESS = "1";
      } else {
        delete stepEnv.FUSION_HEADLESS;
      }

      // (U1) Load the step's named skill into THIS session. The interactive fix
      // proved the resolver works when fed BOTH a requested name AND a discovery
      // path (compound-engineering-skill-resolution.test.ts). Here we mirror it:
      // merge the step's skillName (both namespaced `compound-engineering:ce-work`
      // and bare `ce-work` — the resolver matches bare names case-insensitively)
      // into the resolved requestedSkillNames, and pass the CE install root (from
      // the injected FUSION_CE_SKILLS_DIR env) as additionalSkillPaths so the
      // loader can actually discover the bundled SKILL.md. Without both halves the
      // named skill was only prompt text pointing at a skill the session never had.
      let effectiveSkillSelection = skillContext.skillSelectionContext;
      const ceSkillsDir = typeof stepEnv.FUSION_CE_SKILLS_DIR === "string" && stepEnv.FUSION_CE_SKILLS_DIR.trim()
        ? stepEnv.FUSION_CE_SKILLS_DIR.trim()
        : undefined;
      if (workflowStep.skillName && workflowStep.skillName.trim()) {
        const namespaced = workflowStep.skillName.trim();
        const bare = namespaced.includes(":") ? namespaced.slice(namespaced.lastIndexOf(":") + 1) : namespaced;
        const existing = effectiveSkillSelection?.requestedSkillNames ?? [];
        const mergedNames = [...new Set([...existing, namespaced, bare])];
        effectiveSkillSelection = {
          projectRootDir: effectiveSkillSelection?.projectRootDir ?? deps.rootDir,
          ...(effectiveSkillSelection?.sessionPurpose ? { sessionPurpose: effectiveSkillSelection.sessionPurpose } : { sessionPurpose: "executor" }),
          requestedSkillNames: mergedNames,
          forcedSkillNames: [...new Set([...(effectiveSkillSelection?.forcedSkillNames ?? []), namespaced, bare])],
        };
      }
      const additionalSkillPaths = mergeAdditionalSkillPaths(skillContext.additionalSkillPaths, ceSkillsDir ? [ceSkillsDir] : undefined);
      // FNXC:WorkflowSteps 2026-07-30-21:40:
      // FN-8461 / GitHub #2388: workflow steps resolve skills from enabled-plugin
      // body directories and the optional CE install root. Warn only after merging
      // those sources when THIS named skill remains undiscoverable: a non-empty path
      // array for another skill is not viable, while an actual plugin body makes CE
      // env absence expected rather than misleading operator-facing noise.
      if (
        workflowStep.skillName?.trim()
        && !isWorkflowStepSkillDiscoverable(workflowStep.skillName.trim(), additionalSkillPaths, ceSkillsDir)
      ) {
        await deps.store.logEntry(
          task.id,
          `[skill-load] Workflow step '${workflowStep.name}' requests skill '${workflowStep.skillName}' but it cannot be discovered from configured plugin body directories or FUSION_CE_SKILLS_DIR; the step runs with role-fallback skills only.`,
        );
      }
      const logBrowserVerificationActivity = async (message: string) => {
        await deps.store.logEntry(task.id, message);
        await deps.store.appendAgentLog(task.id, message, "status", undefined, "reviewer");
      };
      if (workflowStep.requiresBrowser === true) {
        effectiveSkillSelection = augmentSessionSkillsForBrowserStep(effectiveSkillSelection, deps.rootDir);
        await logBrowserVerificationActivity(`[browser-verification] starting browser verification for task ${task.id} using step '${workflowStep.name}'`);
        const browserProbe = await probeAgentBrowserAvailability(execAsync as AgentBrowserExec, {
          cwd: worktreePath,
          env: stepEnv,
          timeoutMs: 5_000,
        });
        await logBrowserVerificationActivity(formatAgentBrowserAvailabilityLog(browserProbe));
        /*
        FNXC:WorkflowStepNotRun 2026-08-28-14:13:
        A missing or hung agent-browser probe means browser verification never started. Return a
        successful control-flow outcome with the fixed not-run reason before session creation so the
        graph advances without allowing a model fast-bail to masquerade as an approval.
        */
        if (!browserProbe.available) {
          return {
            success: true,
            notRunReason: "tooling-unavailable",
            output: `${workflowStep.name} did not run: the agent-browser CLI is unavailable (${browserProbe.reason ?? "unknown reason"}). NOTHING WAS VERIFIED.`,
          };
        }
      }

      // (U8b) Coding-mode skill steps fan out to ce-<persona> subagents via
      // fn_spawn_agent (read the persona def, pass its body as systemPromptOverride).
      // That tool is registered only in the main executor session — never here —
      // so coding mode granted write/edit but NOT spawn. Register it for
      // coding-mode steps now; readonly steps keep no spawn (filterCustomToolsForReadonly
      // strips it). The spawn tool inherits the injected env so children also see
      // FUSION_CE_AGENTS_DIR.
      //
      // (U9 / KTD-4, Risk-1) ACCEPTED WRITE-CAPABILITY POSTURE: coding mode also
      // exposes write/edit. The CE plan/code-review steps run coding ONLY to gain
      // spawn (they are not supposed to mutate the tree), but the tool policy is
      // binary today — coding is the only mode that carries fn_spawn_agent. There
      // is NO engine guard preventing those steps from writing; the only protection
      // is skill discipline plus the U6 no-diff detection assertion. The proper fix
      // (a dedicated readonly-plus-spawn tool mode) is deferred; this is a
      // knowingly-accepted gap, not a closed one — re-evaluate before enabling the
      // CE workflow for genuinely-unattended (FUSION_HEADLESS) LFG/pipeline runs.
      /*
      FNXC:ReviewGateVerdictSurface 2026-12-07-03:50 (RUFU-1322):
      The round's own pen is observed, not merely granted: `fn_record_plan_review_verdict` refuses a verdict
      whose artifact moved under the round UNLESS this session moved it (Plan Review is designed to revise
      the plan it reviews). One boolean per attempt, set by the wrapper only on a non-error write.
      */
      let planReviewPromptWrittenByThisRound = false;
      const planReviewPromptTools: ToolDefinition[] = allowPlanReviewPromptWrite
        ? [withPromptWriteObserved(createTaskPromptWriteTool(deps.sharedWorkerTools, task.id), () => { planReviewPromptWrittenByThisRound = true; })]
        : [];
      const planReviewVerdictTools: ToolDefinition[] = offerPlanReviewVerdictTool
        ? [createPlanReviewVerdictTool({
            store: deps.store,
            taskId: task.id,
            gateId: effectiveWorkflowStepId,
            ...(planReviewArtifactFingerprint !== undefined ? { dispatchArtifactFingerprint: planReviewArtifactFingerprint } : {}),
            artifactRewrittenByThisRound: () => planReviewPromptWrittenByThisRound,
            readPrompt: async (taskId: string) => {
              try {
                return await deps.readTaskArtifact(taskId, "PROMPT.md");
              } catch {
                // An unreadable durable artifact is a named refusal inside the hand-off, never a crash here.
                return undefined;
              }
            },
            getRunContextFor: deps.getRunContextFor,
          })]
        : [];
      const codingCustomTools: ToolDefinition[] = toolMode === "coding"
        ? [deps.createSpawnAgentTool(task.id, worktreePath, settings, stepEnv)]
        : [];
      const postMergeEvidenceTools = workflowStep.phase === "post-merge"
        ? createPostMergeEvidenceTools(deps.sharedWorkerTools, task.id, settings, task.assignedAgentId ?? undefined)
        : [];
      const workflowCustomTools = [...planReviewPromptTools, ...planReviewVerdictTools, ...codingCustomTools, ...postMergeEvidenceTools];
      const readonlyCustomTools = toolMode === "readonly"
        ? filterCustomToolsForReadonly(workflowCustomTools, {
            allowTool: (tool) => (allowPlanReviewPromptWrite && tool.name === "fn_task_prompt_write")
              || planReviewVerdictTools.some((allowed) => allowed.name === tool.name)
              || postMergeEvidenceTools.some((allowed) => allowed.name === tool.name),
          })
        : { allowed: workflowCustomTools, denied: [] as string[] };
      if (toolMode === "readonly" && readonlyCustomTools.denied.length > 0) {
        await deps.store.logEntry(
          task.id,
          `[readonly-violation] Workflow step '${workflowStep.name}' dropped denied custom tools: ${readonlyCustomTools.denied.join(", ")}`,
        );
      }

      /*
       * FNXC:Settings-ThinkingLevel 2026-07-10-00:00:
       * WorkflowStep sessions resolve reasoning effort as node/step `thinkingLevel` first, then the task override for their selected model lane, then settings defaults/lane fallbacks.
       *
       * FNXC:Settings-ThinkingLevel 2026-07-10-14:20:
       * The step's own `fallback` attempt already swaps to a distinct model (validator fallback OR global fallback pair) — it must honor THAT model's fallback thinking level, not silently reuse the primary lane's thinking level. Route by which candidate `fallback.label` actually matched instead of only special-casing `validatorFallback`.
       */
      const workflowStepThinkingSource = workflowStep.thinkingLevel
        ?? (isReviewTypeWorkflowStep ? task.validatorThinkingLevel ?? task.thinkingLevel : task.thinkingLevel);
      const workflowStepThinkingLevel = attempt.kind === "configured-fallback"
        ? isReviewTypeWorkflowStep
          ? resolveValidatorFallbackThinkingLevel(workflowStepThinkingSource, settings)
          : resolveExecutorFallbackThinkingLevel(workflowStepThinkingSource, settings)
        : isReviewTypeWorkflowStep
          ? resolveValidatorThinkingLevel(workflowStepThinkingSource, settings)
          : resolveExecutorThinkingLevel(workflowStepThinkingSource, settings);
      const workflowStepFallbackThinkingLevel = isReviewTypeWorkflowStep
        ? resolveValidatorFallbackThinkingLevel(workflowStepThinkingSource, settings)
        : resolveExecutorFallbackThinkingLevel(workflowStepThinkingSource, settings);
      if (allowReadonlyMcpTools) {
        await deps.store.logEntry(
          task.id,
          `Workflow step '${workflowStep.name}' enabled read-only MCP servers: ${readonlyMcpServerAllowlist.join(", ")}`,
        );
      }
      const mcpServers = await deps.resolveMcpServers(undefined);
      if (graphSignal?.aborted) return graphAbortedOutcome();
      const { session } = await createResolvedAgentSession({
        promptTelemetry: { store: deps.store, lane: "workflow-step", taskId: task.id, agentId: task.assignedAgentId ?? null, nodeId: task.effectiveNodeId ?? task.nodeId ?? null },
        sessionPurpose: "executor",
        taskExecutionSession: true,
        runtimeHint: workflowRuntimeHint,
        pluginRunner: deps.options.pluginRunner,
        cwd: worktreePath,
        ...(stepOptions?.sessionBoundary ? { sessionBoundary: stepOptions.sessionBoundary } : {}),
        systemPrompt: stepSystemPrompt,
        tools: toolMode,
        ...(toolMode === "readonly" ? {
          readonlyCustomToolAllowlist: [
            ...planReviewPromptTools.map((tool) => tool.name),
            ...planReviewVerdictTools.map((tool) => tool.name),
            ...postMergeEvidenceTools.map((tool) => tool.name),
          ],
        } : {}),
        defaultProvider: provider,
        defaultModelId: modelId,
        ...(attempt.kind !== "configured-fallback" && primaryCredentialInstanceId
          ? { credentialInstanceId: primaryCredentialInstanceId }
          : {}),
        fallbackProvider: workflowFallback.provider,
        fallbackModelId: workflowFallback.modelId,
        fallbackThinkingLevel: workflowStepFallbackThinkingLevel,
        defaultThinkingLevel: workflowStepThinkingLevel,
        runAuditor: createRunAuditor(deps.store, deps.getRunContextFor(task.id)),
        settings,
        taskEnv: stepEnv,
        mcpServers,
        ...(allowReadonlyMcpTools
          ? {
              allowMcpToolsInReadonly: true,
              readonlyMcpServerAllowlist,
            }
          : {}),
        // FNXC:SessionRouting 2026-06-24-11:20:
        // #1675: propagate task id so workflow-step requests carry the same
        // X-Session-Id/X-Session-Affinity as the primary session.
        taskId: task.id,
        // FNXC:PluginSkills 2026-07-12-00:00: Workflow-step sessions union plugin skill body dirs with CE's FUSION_CE_SKILLS_DIR so neither plugin-package nor compound-engineering skills are overwritten.
        // Skill selection: assigned-agent / role-fallback skills, plus the step's own named skill (U1) made discoverable via additionalSkillPaths.
        ...(effectiveSkillSelection ? { skillSelection: effectiveSkillSelection } : {}),
        ...(additionalSkillPaths ? { additionalSkillPaths } : {}),
        // FNXC:SkillResolution 2026-08-16-03:19: Workflow steps are task-bound
        // sessions too, so mirror the shared resolver's one-session summary into
        // the task log; unresolved forced requests remain observable but are never
        // presented to the model as required reading.
        onSkillSummary: async (summary) => {
          const unavailable = summary.unresolvedForcedSkills.length
            ? `; forced-unavailable: [${summary.unresolvedForcedSkills.map((entry) => `${entry.requestedName} (${entry.reason})`).join(", ")}]`
            : "";
          await deps.store.logEntry(
            task.id,
            `[skills] [executor]${dispatchLabel ? ` [${dispatchLabel}]` : ""} ${summary.availableCount} skill(s) available; forced: ${summary.forcedSkillNames.length ? `[${summary.forcedSkillNames.join(", ")}]` : "none"}${unavailable}`,
          );
        },
        ...(readonlyCustomTools.allowed.length > 0
          ? { customTools: readonlyCustomTools.allowed, fusionTools: readonlyCustomTools.allowed }
          : {}),
      });
      if (graphSignal?.aborted) {
        try { session.dispose(); } catch { /* best-effort */ }
        return graphAbortedOutcome();
      }
      // FNXC:CommandCenterActivity 2026-08-15-22:15: session boundary for the workflow-step runtime session (restored post-wave-18).
      emitAgentSessionStart({ store: deps.store, agentId: sessionTask.assignedAgentId ?? null, taskId: task.id, nodeId: task.effectiveNodeId ?? task.nodeId ?? null, model: primaryModelId ?? null, provider: primaryProvider ?? null, lane: "executor" });

      const workflowModelDetails = formatModelMarkerDetails(
        describeModel(session),
        workflowStepThinkingLevel,
        [
          useOverride && attempt.kind !== "configured-fallback" ? "workflow step override" : "",
          attempt.kind === "configured-fallback"
            ? `configured fallback after ${triggerLabel(attempt.trigger)}`
            : "",
        ],
      );
      const workflowModelMarker = `Workflow step '${workflowStep.name}'${dispatchLabel ? ` [${dispatchLabel}]` : ""} using model: ${workflowModelDetails}`;
      executorLog.debug(`${task.id}: ${workflowModelMarker}`);
      if (workflowModelMarker !== lastEmittedModelMarker) {
        lastEmittedModelMarker = workflowModelMarker;
        await deps.store.logEntry(task.id, workflowModelMarker);
      }
      if (graphSignal?.aborted) {
        try { session.dispose(); } catch { /* best-effort */ }
        return graphAbortedOutcome();
      }
      deps.setActiveWorkflowStepSession(task.id, session, worktreePath, createSeenSteeringIds(task));
      // FNXC:TaskTiming 2026-07-30-21:40: graph-owned Plan Review is the only
      // post-spec planning lane. Start before prompting and finalize in finally before any replan handoff.
      const ownsPlanningSegment = workflowStep.id === "graph:plan-review-step" || workflowStep.name === "Plan Review";
      if (ownsPlanningSegment) {
        deps.activePlanningWorkflowSessions.add(task.id);
        const planningStart = startPlanningSegment(task);
        try {
          if (planningStart.planningStartedAt) await deps.store.updateTask(task.id, planningStart);
        } catch (error) {
          deps.activePlanningWorkflowSessions.delete(task.id);
          throw error;
        }
      }

      let output = "";
      let acceptSessionEvents = true;
      /*
      FNXC:RetentionCensus 2026-11-06-11:45 (RUFU-871):
      `output` accumulates a whole step's assistant text in ONE string and is the only producer of the
      100-220 KiB strings the heap snapshots named. This gauge reports how much of that text the process holds
      right now and how much it has ever produced, onto `/metrics`.
      `stopAcceptingText()` exists because `acceptSessionEvents = false` is the real invariant boundary: after
      it no delta can reach `output` again, so it is exactly where live tracking must end. Setting the flag at
      six sites and ending the gauge at six sites would let the two drift; one helper makes them one event. A
      thrown path that reaches neither is recovered by the gauge's stale sweep, and `end()` is idempotent by
      contract, so a second call is harmless.
      */
      const outputGauge = beginStepOutputCapture(`${task.id}:${workflowStep.id}`);
      const stopAcceptingText = (): void => {
        acceptSessionEvents = false;
        outputGauge.end();
      };
      /* FNXC:AssistantTextCapture 2026-09-08-14:13: Workflow verdict output must include terminal text blocks exactly once, even when providers omit deltas. */
      const capture = createAssistantStreamCapture({
        onText: (delta) => { output += delta; outputGauge.add(delta.length); agentLogger.onText(delta); },
        onThinking: (delta) => agentLogger.onThinking(delta),
      });
      let detectedQuestion: string | null = null;
      let resolveQuestion: ((value: "await-input") => void) | undefined;
      const questionPromise = new Promise<"await-input">((resolve) => {
        resolveQuestion = resolve;
      });
      session.subscribe((event) => {
        if (!acceptSessionEvents) return;
        capture.handleAgentEvent(event);
        if (event.type === "tool_execution_start") {
          agentLogger.onToolStart(event.toolName, event.args as Record<string, unknown> | undefined);
          if (!unattended && detectedQuestion === null) {
            const question = parseAwaitInputQuestionToolCall(
              event.toolName,
              event.args as Record<string, unknown> | undefined,
            );
            if (question) {
              detectedQuestion = question;
              resolveQuestion?.("await-input");
            }
          }
        }
        if (event.type === "tool_execution_end") {
          agentLogger.onToolEnd(event.toolName, event.isError, event.result);
        }
      });

      let timedOut = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<"timeout">((resolveTimeout) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          resolveTimeout("timeout");
        }, timeoutMs);
      });

      try {
        const promptPromise = promptWithFallback(
          session,
          appendRequestVolatileContext(
            `Execute the workflow step "${workflowStep.name}" for task ${task.id}.\n\n` +
            `Review the work done in this worktree and evaluate it against the criteria in your instructions.`,
            stepVolatileContext,
          ),
        );

        const outcome = await Promise.race([
          promptPromise.then(() => "completed" as const),
          timeoutPromise,
          questionPromise,
        ]);

        if (graphSignal?.aborted) {
          stopAcceptingText();
          try { session.dispose(); } catch { /* best-effort */ }
          await agentLogger.flush();
          return graphAbortedOutcome();
        }

        if (outcome === "await-input" && detectedQuestion) {
          stopAcceptingText();
          try { session.dispose(); } catch { /* best-effort */ }
          await agentLogger.flush();
          return {
            success: true,
            output: `===FUSION_AWAIT_INPUT===\n${detectedQuestion}\n===END_FUSION_AWAIT_INPUT===`,
          };
        }

        if (outcome === "timeout") {
          stopAcceptingText();
          const timedOutAttemptLabel = attemptLabel(attempt);
          executorLog.warn(`${task.id}: workflow step '${workflowStep.name}' (${timedOutAttemptLabel}) timed out after ${timeoutMs}ms — disposing session`);
          await deps.store.logEntry(
            task.id,
            `Workflow step '${workflowStep.name}' ${timedOutAttemptLabel} model timed out after ${Math.round(timeoutMs / 1000)}s — aborting session`,
          );
          if (workflowStep.requiresBrowser === true) {
            await logBrowserVerificationActivity(`[browser-verification] finished browser verification for task ${task.id}: timed out`);
          }
          // FNXC:TaskCost 2026-07-30-21:40: Plan Review tokens are task cost;
          // snapshot before timeout disposal just like normal completion.
          await accumulateSessionTokenUsage(deps.store, task.id, session, { agentId: task.assignedAgentId ?? undefined, role: "executor", lane: "workflow-step" });
          try { session.dispose(); } catch { /* best-effort */ }
          await agentLogger.flush();
          // Detached: telemetry about an expired attempt must never delay or reshape its disposition.
          emitStepTimeoutAudit(attempt);
          return {
            success: false,
            error: `workflow step timed out after ${timeoutMs}ms`,
            timedOut: true,
            ...(requireVerdict ? { verdictRequired: true } : {}),
          };
        }

        // Completed within the timeout — let any post-completion errors surface.
        checkSessionError(session);

        /*
        FNXC:PlanReviewNoOp 2026-08-09-22:10:
        Thread optionalGroupId so Plan Review CLOSE_NO_OP is accepted only for that group.
        */
        let parsed = requireVerdict
          ? parseWorkflowStepOutput(output, { optionalGroupId })
          : parseWorkflowStepOutput(output, { requireVerdict: false, optionalGroupId });

        /*
        FNXC:ReviewVerdictAuthority 2026-09-03-05:40:
        A verdict-required review cannot finish without authored lifecycle authority. Ask the already-live
        reviewer exactly once for the verdict envelope only, before token accounting and disposal; never
        re-review, use tools, infer approval from prose, or loop. A missing, invalid, failed, or timed-out
        repair remains malformed and is persisted as a failed review by the graph.
        */
        let verdictRepairResult: WorkflowStepVerdictRepairOutcome = "unavailable";
        let repairedVerdict: ReturnType<typeof parseWorkflowStepVerdictRepair> = null;
        if (requireVerdict && parsed.malformed) {
          const repairStart = output.length;
          const originalReviewOutput = output;
          const repairTimeoutMs = Math.min(timeoutMs, WORKFLOW_STEP_VERDICT_REPAIR_TIMEOUT_MS);
          let repairTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            const repairTimeout = new Promise<"timeout">((resolve) => {
              repairTimer = setTimeout(() => resolve("timeout"), repairTimeoutMs);
            });
            const repairPrompt = promptWithFallback(session, WORKFLOW_STEP_VERDICT_REPAIR_PROMPT(optionalGroupId));
            const repairOutcome = await Promise.race([
              repairPrompt.then(() => "completed" as const),
              repairTimeout,
            ]);
            if (repairOutcome === "completed") {
              repairedVerdict = parseWorkflowStepVerdictRepair(output.slice(repairStart), { optionalGroupId });
              if (repairedVerdict) {
                const repairedNotes = repairedVerdict === "CLOSE_NO_OP"
                  ? undefined
                  : parseWorkflowStepOutput(
                    `${originalReviewOutput}\n${JSON.stringify({ verdict: repairedVerdict })}`,
                    { optionalGroupId },
                  );
                parsed = repairedVerdict === "CLOSE_NO_OP"
                  ? { output: "", verdict: repairedVerdict, notes: "" }
                  : repairedNotes!;
                verdictRepairResult = "repaired";
              } else {
                verdictRepairResult = "empty";
              }
            } else {
              verdictRepairResult = "timed-out";
            }
          } catch {
            verdictRepairResult = "failed-soft";
          } finally {
            if (repairTimer) clearTimeout(repairTimer);
            try {
              await deps.store.logEntry(
                task.id,
                `[pre-merge] Workflow step '${workflowStep.name}' requested a missing verdict`,
                verdictRepairResult,
              );
            } catch {
              // FNXC:ReviewVerdictAuthority 2026-09-03-05:40: Best-effort verdict-repair telemetry cannot fail the review step.
            }
            const context = deps.getRunContextFor(task.id);
            if (context && verdictRepairResult !== "unavailable") await emitBoundedRunAudit(deps.store, {
              taskId: task.id,
              agentId: context.agentId,
              runId: context.runId,
              domain: "database",
              mutationType: "task:review-verdict-repaired",
              target: task.id,
              metadata: {
                taskId: task.id,
                workflowStepId: sameGateStepId,
                outcome: verdictRepairResult,
                ...(repairedVerdict ? { verdict: repairedVerdict } : {}),
              },
            });
          }
        }

        /*
        FNXC:ReviewVerdictNotes 2026-08-28-21:23:
        Repair a missing rationale as one bounded continuation on the already-live session: the verdict
        is decided and the review context is loaded, while a second session would pay for a full review
        and could destabilize that decision. This seam serves singular reviews, workspace Plan Review,
        and each workspace repository Code Review, so the budget is one prompt per session, not per task.
        Run before the token snapshot so repair usage remains task cost.
        */
        let repairResult: WorkflowStepNotesRepairOutcome = "unavailable";
        if (parsed.verdict && parsed.notesMissing && parsed.verdict !== "CLOSE_NO_OP") {
          const repairStart = output.length;
          const repairTimeoutMs = Math.min(timeoutMs, WORKFLOW_STEP_NOTES_REPAIR_TIMEOUT_MS);
          let repairTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            const repairTimeout = new Promise<"timeout">((resolve) => {
              repairTimer = setTimeout(() => resolve("timeout"), repairTimeoutMs);
            });
            const repairPrompt = promptWithFallback(session, WORKFLOW_STEP_NOTES_REPAIR_PROMPT(parsed.verdict));
            const repairOutcome = await Promise.race([
              repairPrompt.then(() => "completed" as const),
              repairTimeout,
            ]);
            if (repairOutcome === "completed") {
              const repairedNotes = parseWorkflowStepNotesRepair(output.slice(repairStart), parsed.verdict);
              if (repairedNotes) {
                const { notesMissing: _notesMissing, ...original } = parsed;
                parsed = { ...original, output: repairedNotes, notes: repairedNotes };
                repairResult = "repaired";
              } else {
                repairResult = "empty";
              }
            } else {
              repairResult = "timed-out";
            }
          } catch {
            repairResult = "failed-soft";
          } finally {
            if (repairTimer) clearTimeout(repairTimer);
            try {
              await deps.store.logEntry(
                task.id,
                `[pre-merge] Workflow step '${workflowStep.name}' requested missing verdict notes`,
                repairResult,
              );
            } catch {
              // FNXC:ReviewVerdictNotes 2026-08-28-21:23: Best-effort repair telemetry cannot fail the review step.
            }
            const context = deps.getRunContextFor(task.id);
            if (context && repairResult !== "unavailable") await emitBoundedRunAudit(deps.store, {
              taskId: task.id,
              agentId: context.agentId,
              runId: context.runId,
              domain: "database",
              mutationType: "task:review-notes-repaired",
              target: task.id,
              metadata: {
                taskId: task.id,
                workflowStepId: sameGateStepId,
                verdict: parsed.verdict,
                outcome: repairResult,
              },
            });
          }
        }

        await accumulateSessionTokenUsage(deps.store, task.id, session, {
          agentId: task.assignedAgentId ?? undefined,
          role: "executor",
          lane: "workflow-step",
        });
        stopAcceptingText();
        session.dispose();
        await agentLogger.flush();
        if (parsed.verdict) {
          /*
           * FNXC:ReviewSeverityGate 2026-08-10-17:33:
           * Apply the severity gate HERE, at the single parse boundary, so the rewritten verdict is what
           * every downstream consumer sees (step-result status mapping, remediation routing, Review tab,
           * merge blocking). Downgrading later would leave the persisted verdict disagreeing with the
           * routing decision. A finding-less REVISE is non-blocking because it cannot produce
           * remediation; an unclassified open finding remains fail-closed and blocks.
           */
          /*
          FNXC:ReviewVerdictAuthority 2026-09-05-22:54:
          FN-295: a verdict rescued from a MALFORMED payload carries no findings because they could not
          be parsed. Tell the severity gate so it fails closed instead of reading the empty list as
          "nothing blocking" — that read turned a REVISE with three `high` findings into an approval and
          sent the card into execution on a rejected plan.
          */
          const findingsUnreadable = verdictRepairResult === "repaired" && (parsed.findings?.length ?? 0) === 0;
          const gated = reviewBlockingSeverity
            ? applyReviewSeverityGate({
              verdict: parsed.verdict,
              findings: parsed.findings,
              threshold: reviewBlockingSeverity,
              findingsUnreadable,
            })
            : undefined;
          const severityVerdict = (gated?.verdict ?? parsed.verdict) as typeof parsed.verdict;
          // FNXC:PostMergeUnrelatedFailures 2026-10-06-22:45: Unrelated or unattributed post-merge failures never block completion; see applyPostMergeBlockingGate.
          const postMergeGated = workflowStep.phase === "post-merge"
            ? applyPostMergeBlockingGate({ verdict: severityVerdict, blockingReason: parsed.blockingReason })
            : undefined;
          const effectiveVerdict = (postMergeGated?.verdict ?? severityVerdict) as typeof parsed.verdict;
          if (postMergeGated?.downgraded) {
            await deps.store.logEntry(
              task.id,
              `[post-merge] ${workflowStep.name} returned REVISE without attributing it to a regression introduced by this task or to pending post-landing evidence — recorded as APPROVE_WITH_NOTES.`,
              parsed.notes,
            );
          }
          if (gated?.downgraded) {
            await deps.store.logEntry(
              task.id,
              `[pre-merge] ${workflowStep.name} returned REVISE with no finding at or above "${reviewBlockingSeverity}" — recorded as APPROVE_WITH_NOTES; ${gated.advisory.length} advisory finding(s) handed to the implementer.`,
            );
            // Non-fatal: losing the advisory carry-forward must never fail the step itself.
            await injectReviewAdvisoryNotes(deps.store, task, workflowStep.name, gated.advisory).catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              executorLog.warn(`${task.id}: failed to carry forward advisory review findings: ${msg}`);
            });
          }
          if (effectiveVerdict === "APPROVE" || effectiveVerdict === "APPROVE_WITH_NOTES") {
            const refusal = await refuseUncommittedApproval();
            if (refusal) return { ...refusal, findings: [...(parsed.findings ?? []), ...(refusal.findings ?? [])] };
          }
          const revisionRequested = effectiveVerdict === "REVISE";

          /*
          FNXC:PreMergeApproval 2026-09-01-06:53:
          FN-9234 removes the inline-fix wedge where this lane approved the pre-fix diff while the
          merge gate probes base..HEAD. Only this reviewing lane may re-bind after a proven
          fast-forward because no other lane inspected its new content. REVISE retains the original
          input identity because convergence compares the input each remediation round received.
          */
          if (isReviewTypeWorkflowStep && !isPlanReviewStep && !revisionRequested) {
            const priorReviewedCommitSha = reviewedCommitSha;
            const currentHeadSha = await readHeadSha(worktreePath);
            const fastForwardAdvance = await isFastForwardAdvance(worktreePath, priorReviewedCommitSha, currentHeadSha);
            const baseIsAncestor = await isFastForwardAdvance(worktreePath, baseRef, currentHeadSha);
            const decision = classifyReviewInlineFixRecapture({
              verdict: effectiveVerdict,
              reviewKind: workflowStepMetadata.reviewKind,
              reviewedCommitSha: priorReviewedCommitSha,
              currentHeadSha,
              baseRef,
              fastForwardAdvance,
              baseIsAncestor,
              fingerprintProbeAvailable: true,
            });
            if (decision.recapture) {
              // A post-review fingerprint is evidence only: an unreadable probe must preserve the
              // already-recorded approval identity rather than converting a completed review to failure.
              try {
                /*
                FNXC:ReviewInputProof 2026-11-10-23:31 (RUFU-521):
                The recapture MUST apply the same target rule the dispatch lane used, or a post-review
                recompute on a drifted checkout would disagree with the identity the reviewer was
                actually dispatched against. `baseRef` is this lane's already-resolved base, which the
                composition still re-validates as an ancestor of the branch tip.

                FNXC:ReviewInputBaseIdentity 2026-12-12-00:55 (RUFU-734): probed directly so the base
                the recaptured fingerprint measured against replaces the row's recorded base in the same
                breath — the fingerprint and its base identity can never drift apart on this write.
                */
                const recaptureProbe = await probeSingularReviewDiffFingerprint({
                  worktreePath,
                  /*
                  FNXC:ReviewInputProofBase 2026-12-13-12:58 (RUFU-1066):
                  A `head-fallback` base is a scoping hint, never a proof base: the recapture probe
                  re-validates its recorded base as an ancestor of the branch tip, and `HEAD~1` always
                  passes that check, so handing it over would re-open exactly the hole the fail-closed
                  authority option closes. The recapture then answers `no-diff-base` (probe unavailable,
                  the already-recorded approval identity preserved) instead of binding HEAD~1.
                  */
                  recordedBaseCommitSha: baseProvenance === "head-fallback" ? undefined : baseRef,
                  branchRef: reviewTargetBranch,
                  ...(reviewIntegrationBranch !== undefined ? { integrationBranch: reviewIntegrationBranch } : {}),
                });
                const recapturedFingerprint = workflowStepMetadata.reviewKind === "code"
                  ? (recaptureProbe.state === "empty" ? EMPTY_REVIEW_DIFF_FINGERPRINT : recaptureProbe.state === "fingerprint" ? recaptureProbe.fingerprint : undefined)
                  : (recaptureProbe.state === "fingerprint" ? recaptureProbe.fingerprint : undefined);
                const finalDecision = classifyReviewInlineFixRecapture({
                  verdict: effectiveVerdict,
                  reviewKind: workflowStepMetadata.reviewKind,
                  reviewedCommitSha: priorReviewedCommitSha,
                  currentHeadSha,
                  baseRef,
                  fastForwardAdvance,
                  baseIsAncestor,
                  fingerprintProbeAvailable: recapturedFingerprint !== undefined,
                });
                if (finalDecision.recapture && currentHeadSha) {
                  reviewInputFingerprint = recapturedFingerprint;
                  if (recaptureProbe.state !== "unavailable") reviewInputBaseSha = recaptureProbe.baseSha;
                  reviewedCommitSha = currentHeadSha;
                  const resolvedInReviewFindingCount = parsed.findings?.filter((finding) => finding.resolution === "resolved-in-review").length ?? 0;
                  await deps.store.logEntry(task.id, `[pre-merge] ${workflowStep.name} re-captured its own review identity after fast-forward ${priorReviewedCommitSha?.slice(0, 7)} → ${currentHeadSha.slice(0, 7)} (${finalDecision.reason})`);
                  const runContext = deps.getRunContextFor(task.id);
                  if (runContext) await emitBoundedRunAudit(deps.store, {
                    taskId: task.id,
                    agentId: runContext.agentId,
                    runId: runContext.runId,
                    domain: "git",
                    mutationType: "task:review-input-recaptured",
                    target: task.id,
                    metadata: {
                      taskId: task.id,
                      workflowStepId: workflowStep.id,
                      verdict: effectiveVerdict,
                      resolvedInReviewFindingCount,
                      reason: finalDecision.reason,
                    },
                  });
                }
              } catch {
                // Keep the original pre-dispatch identity; an unproven tree must still face the gate.
              }
            }
          }
          if (workflowStep.requiresBrowser === true) {
            await logBrowserVerificationActivity(`[browser-verification] finished browser verification for task ${task.id}: verdict ${effectiveVerdict}`);
          }
          const noNotesReason = repairResult === "repaired" ? "unavailable" : repairResult;
          const noNotesNotice = parsed.notesMissing && parsed.verdict !== "CLOSE_NO_OP"
            ? workflowStepVerdictNoNotesNotice(effectiveVerdict, noNotesReason)
            : undefined;
          return {
            success: !revisionRequested,
            revisionRequested,
            output: noNotesNotice ?? parsed.output,
            verdict: effectiveVerdict,
            ...(requireVerdict ? { verdictRequired: true } : {}),
            notes: noNotesNotice ?? parsed.notes,
            ...(parsed.notesMissing ? { notesMissing: true } : {}),
            ...(parsed.findings ? { findings: parsed.findings } : {}),
            ...(reviewInputFingerprint ? { reviewInputFingerprint } : {}),
            ...(reviewInputBaseSha ? { reviewInputBaseSha } : {}),
            ...(planReviewArtifactFingerprint ? { planReviewArtifactFingerprint } : {}),
            ...(reviewedCommitSha ? { reviewedCommitSha } : {}),
            ...(repositoryScopeRevision !== undefined ? { repositoryScopeRevision } : {}),
            ...(parsed.supersededFindingSourceWorkflowStepId && parsed.supersededFindingIds ? { supersededFindingSourceWorkflowStepId: parsed.supersededFindingSourceWorkflowStepId, supersededFindingIds: parsed.supersededFindingIds } : {}),
          };
        }

        if (parsed.malformed) {
          const malformedReason = parsed.malformedReason ?? "no-verdict";
          const missingVerdictNotice = workflowStepMissingVerdictNotice(malformedReason);
          await deps.store.logEntry(
            task.id,
            `[pre-merge] Workflow step '${workflowStep.name}' produced malformed output (${malformedReason}) — ${missingVerdictNotice}`,
          );
          if (workflowStep.requiresBrowser === true) {
            await logBrowserVerificationActivity(`[browser-verification] finished browser verification for task ${task.id}: malformed output`);
          }
          return {
            success: false,
            output: parsed.output,
            error: `malformed output — ${malformedReason}`,
            notes: missingVerdictNotice,
            malformed: true,
            ...(requireVerdict ? { verdictRequired: true } : {}),
            ...(reviewedCommitSha ? { reviewedCommitSha } : {}),
          };
        }

        if (workflowStep.requiresBrowser === true) {
          await logBrowserVerificationActivity(`[browser-verification] finished browser verification for task ${task.id}: completed`);
        }
        return { success: true, output: parsed.output };
      } catch (err: unknown) {
        stopAcceptingText();
        await agentLogger.flush();
        // Persist the delta before error disposal so graph-owned planning reviews
        // cannot disappear from operator cost totals.
        await accumulateSessionTokenUsage(deps.store, task.id, session, { agentId: task.assignedAgentId ?? undefined, role: "executor", lane: "workflow-step" });
        try { session.dispose(); } catch { /* best-effort */ }
        if ((err instanceof ReadonlyViolationError) || ((err as { code?: string } | null)?.code === "READONLY_VIOLATION")) {
          const violation = err as ReadonlyViolationError;
          const deniedTool = violation.toolName || "unknown";
          await deps.store.logEntry(
            task.id,
            `[readonly-violation] Workflow step '${workflowStep.name}' attempted denied tool '${deniedTool}'`,
          );
          if (workflowStep.requiresBrowser === true) {
            await logBrowserVerificationActivity(`[browser-verification] finished browser verification for task ${task.id}: readonly violation`);
          }
          return { success: false, error: `[readonly-violation] ${violation.message}` };
        }
        const errorMessage = err instanceof Error ? err.message : String(err);
        if (workflowStep.requiresBrowser === true) {
          await logBrowserVerificationActivity(`[browser-verification] finished browser verification for task ${task.id}: failed — ${errorMessage}`);
        }
        return { success: false, error: errorMessage };
      } finally {
        stopAcceptingText();
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (ownsPlanningSegment) {
          try {
            const livePlanningTask = await deps.store.getTask(task.id);
            if (livePlanningTask) {
              const planningEnd = finalizePlanningSegment(livePlanningTask);
              if (planningEnd.planningStartedAt === null) await deps.store.updateTask(task.id, planningEnd);
            }
          } finally {
            // Finalize before releasing Plan Review ownership so triage can only
            // begin a subsequent, non-overlapping planning segment.
            deps.activePlanningWorkflowSessions.delete(task.id);
          }
        }
        const activeWorkflowStepSession = deps.activeWorkflowStepSessions.get(task.id);
        if (activeWorkflowStepSession === session) {
          deps.deleteActiveWorkflowStepSession(task.id, worktreePath);
        }
        // Suppress unused-variable warning; `timedOut` documents intent.
        void timedOut;
      }
    };

    const primaryOutcome = await runOnce(primaryProvider, primaryModelId, { kind: "primary" });
    if (graphSignal?.aborted) return graphAbortedOutcome();
    const primaryMalformed = primaryOutcome.malformed === true;
    if (!primaryOutcome.timedOut && !primaryMalformed) return primaryOutcome;

    const trigger: AttemptTrigger = primaryOutcome.timedOut ? "timeout" : "malformed-output";
    /*
    FNXC:WorkflowStepTimeoutRetry 2026-09-13-14:47:
    A primary timeout or malformed verdict receives exactly one sequential secondary attempt. Prefer
    a distinct configured lane fallback; otherwise dispose and unregister the expired session before
    opening a fresh session with the primary provider, model, credential identity, and step inputs.
    Late events from the retired attempt are inert, and only the secondary aggregate outcome reaches
    graph persistence; a second timeout or malformed response remains fail-closed without a third try.

    FNXC:WorkflowStepTimeoutRetry 2026-09-13-15:25:
    The graph invocation's AbortSignal is the ownership fence for that secondary attempt. Re-check it
    after primary cleanup, after asynchronous retry preparation, after session creation, and before
    registration so a cancelled graph cannot open or publish work under its retired run.
    */
    if (fallback) {
      executorLog.log(`${task.id}: retrying workflow step '${workflowStep.name}' with configured ${fallbackLaneLabel} fallback ${fallback.provider}/${fallback.modelId} after primary ${triggerLabel(trigger)}`);
      await deps.store.logEntry(
        task.id,
        `Workflow step '${workflowStep.name}' starting one configured ${fallbackLaneLabel} fallback attempt after primary ${triggerLabel(trigger)}`,
      );
      const fallbackOutcome = await runOnce(fallback.provider, fallback.modelId, { kind: "configured-fallback", trigger });
      return graphSignal?.aborted ? graphAbortedOutcome() : fallbackOutcome;
    }

    await deps.store.logEntry(
      task.id,
      `Workflow step '${workflowStep.name}' starting one fresh same-model retry after primary ${triggerLabel(trigger)} — no distinct fallback model is configured`,
    );
    const retryOutcome = await runOnce(primaryProvider, primaryModelId, { kind: "same-model-retry", trigger });
    if (graphSignal?.aborted) return graphAbortedOutcome();
    const retryMalformed = retryOutcome.malformed === true;
    if (retryOutcome.timedOut || retryMalformed) {
      const secondaryFailure = retryOutcome.timedOut ? "timed out" : "produced malformed output";
      await deps.store.logEntry(
        task.id,
        `Workflow step '${workflowStep.name}' exhausted its two-attempt budget: the fresh same-model retry after primary ${triggerLabel(trigger)} ${secondaryFailure} (configure ${fallbackSettingsHint} for a distinct fallback)`,
      );
    }
    return retryOutcome;
}
