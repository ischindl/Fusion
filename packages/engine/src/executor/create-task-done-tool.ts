/**
 * FNXC:CodeOrganization 2026-08-03-13:10:
 * createTaskDoneTool peeled from TaskExecutor (U4).
 *
 * FNXC:Lifecycle 2026-07-16-10:20:
 * FN-8141: outcome=blocked is the sanctioned honest exit (no completion claim).
 *
 * FNXC:HonestBlockedExit 2026-08-28-07:48:
 * Blocked exits declare their conditioned obstacle. External obstacles freeze in place, Fusion task
 * dependencies park behind dependency edges, and repairable inside-worktree failures stay in the
 * executor. No blocked exit can move implementation back into planning.
 *
 * FNXC:WorkflowResolvedColumns 2026-07-31-09:20:
 * Completed-task watchdog arms on resolved WIP column, not literal in-progress.
 */
import { Type } from "@earendil-works/pi-ai";
import type { Settings, Task, TaskDetail, TaskRecommendation, TaskStore } from "@fusion/core";
import {
  buildTaskExternalBlockPatch,
  buildTaskExternalBlockReport,
  buildOperatorClosurePatch,
  OPERATOR_CLOSE_REQUIRED,
  OPERATOR_CLOSURE_CLEAR_ACTION,
  isTaskNotFoundError,
  parseNoOpCompletionMarker,
  resolveWipTargetForTask,
  // FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): the completion summary is the most-read agent prose on
  // a card, so it is guarded here too, in this file's existing refusal-feedback shape.
  findDisallowedAgentTextChars,
  formatAgentTextRejection,
} from "@fusion/core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ReviewVerdict } from "../execution/reviewer.js";
import { guardBoundWriteTarget } from "../task-write-target.js";
// FNXC:WorkspaceFinalization 2026-12-04-05:00 (RUFU-653): durable recording of an already-landed
// workspace main checkout (episode + History line), kept in its own module so the wording is testable
// without driving a whole completion run.
import { recordMainCheckoutLanded } from "./record-main-checkout-landed.js";
// FNXC:WorkspaceFinalization 2026-12-04-05:05 (RUFU-653): the dep bag previously restated the invariant
// result inline, so a widening of the accepted arm (`mainCheckoutLanded`) had to be edited in two places
// and silently could not. It now names the one type the implementation returns.
import type { WorktreeInvariantResult } from "./worktree-verify-invariants.js";
/*
FNXC:CompletionClaimEvidence 2026-12-03-09:23 (RUFU-484):
Door A: the completion claim's first contact with the repository. It asks ONE question — do the cited
commits exist in this repository? — and never asks reachability. A pre-merge claim legitimately cites its
own branch commits, and under this repo's `git merge --squash` default those are never ancestors of the
integration ref (KTD3 in `merge/workspace-land-predicate.ts`), so demanding ancestry here would refuse
every honest completion; corroboration is door B's question, asked in `merge/auto-merge-finalization.ts`
at the moment delivery is believed. Paths are likewise not checked here: there is no ref to check them
against until the landing records one, and the persisted claim is re-read there anyway. A refusal is the
in-place shape this tool already uses for a scope leak: the session continues, nothing is written except
the guard's own History line and bounded audit row, `onDone()` is not called, and a corrected claim is
accepted normally. An unmeasurable worktree (missing, or a workspace root that is not a repository) is a
silent proceed, never a refusal.
*/
import {
  COMPLETION_CLAIM_EVIDENCE_REFUSAL_PREFIX,
  enforceCompletionClaimEvidence,
} from "../merge/completion-claim-evidence-guard.js";
import {
  BLOCKED_THRASH_LIMIT,
  buildExternalBlockMetadataPatch,
  classifyBlockedExit,
  classifyExternalObstacle,
  countBlockedThrashHits,
  detectRepairableObstacleHint,
  partitionBlockedByRefs,
} from "../execution-block-classifier.js";
import { mergeEffectiveSettings } from "../project/effective-settings.js";
import { generateSyntheticRunId, type EngineRunContext, type RunAuditor } from "../util/run-audit.js";
import { emitBoundedRunAudit } from "./emit-bounded-run-audit.js";
import { executorLog } from "../logger.js";
/*
FNXC:DependencyRefusal 2026-11-19-00:30 (RUFU-552):
An honest blocked exit is the most valuable thing this tool can produce, and until this card a cyclic
`blockedBy` threw it away: the store refuses the merged dependency list before it writes, so the throw
lost the `status`/`error` park too and the card reported nothing at all. The park is now non-negotiable
and the edge is what degrades.
*/
import { dependencyRefusalResult } from "../tool-store-errors.js";
import {resolveReboundColumnFor, moveTaskToReboundLane} from "./lifecycle-columns.js";
import { evaluateTaskDoneRefusal } from "./task-done-refusal.js";
import { skipBypassTaintUpdateForRefusal } from "./completion-predicates.js";
import { MAX_TASK_DONE_REQUEUE_RETRIES } from "./task-done-refusal-handler.js";
import { validateCompletionRecommendations } from "./validate-completion-recommendations.js";
/*
FNXC:TaskDoneVocabulary 2026-12-15-20:16 (RUFU-1388):
One module owns this tool's closed vocabularies so the schema description, the fail-closed guard in
`execute`, and the tests all read the same list. See the module header for why the const-gated
`Type.Union` shape had to go.
*/
import {
  TASK_DONE_OUTCOME_VALUES,
  TASK_DONE_OBSTACLE_VALUES,
  buildTaskDoneVocabularyRefusal,
  isAdmissibleTaskDoneOutcome,
  isAdmissibleTaskDoneObstacle,
} from "./completion-vocabulary.js";
import type { FinalizeAcceptedNoOpCompletionParams } from "./plan-review-no-op.js";

export type CreateTaskDoneToolDeps = {
  store: TaskStore;
  getRunContextFor: (taskId: string) => EngineRunContext | undefined;
  workflowLifecycleMovesInFlight: Set<string>;
  persistTokenUsage: (taskId: string) => Promise<void>;
  getTaskCompletionBlocker: (task: Task) => Promise<string | undefined>;
  evaluateTaskVerdictProviders: (
    task: TaskDetail,
    opts: Record<string, unknown>,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  verifyWorktreeInvariants: (
    task: Task,
    worktreePathOverride?: string,
    allowReanchor?: boolean,
    options?: { noOpCompletion?: boolean; noOpCompletionReason?: string },
  ) => Promise<WorktreeInvariantResult>;
  evaluateTaskDoneScopeLeak: (
    task: Task,
    worktreePath: string,
    promptContent: string,
    settings: Settings,
    audit?: RunAuditor,
  ) => Promise<{ blocked: false } | { blocked: true; message: string }>;
  scheduleCompletedTaskWatchdog: (taskId: string, source: string) => void;
  /**
   * FNXC:PlanReviewNoOp 2026-08-09-22:10:
   * Shared terminalization for PREMISE STALE / DUPLICATE no-op completion (FN-8841).
   */
  finalizeAcceptedNoOpCompletion: (
    params: FinalizeAcceptedNoOpCompletionParams,
  ) => Promise<{ completed: boolean; hardPauseActive: boolean }>;
};

/**
 * Create fn_task_done for the executor coding session.
 * `codeReviewVerdicts` retained for refusal evaluation compatibility.
 */
export function createTaskDoneTool(
  deps: CreateTaskDoneToolDeps,
  taskId: string,
  worktreePath: string,
  promptContent: string,
  codeReviewVerdicts: Map<number, ReviewVerdict>,
  onDone: () => void,
  audit?: RunAuditor,
): ToolDefinition {
    const store = deps.store;
    return {
      name: "fn_task_done",
      label: "Mark Task Done",
      description:
        "End the task. With outcome=\"completed\" (default): signal that all steps are complete, tests pass, and " +
        "documentation is updated — call as the final action after finishing all work; automatically marks all " +
        "remaining steps as done. At this accepted final checkpoint, when recommendation capture is enabled, submit up to " +
        "the project cap of genuine, task-ready out-of-scope recommendations with stable unique ids, or explicitly send " +
        "recommendations: [] when none qualify; when required by project policy, an explicit array is mandatory, but a shorter list or [] is valid when relevance does not support more; at cap 0, omit recommendations. " +
        "Do not use recommendations for required fixes, blockers, secrets, commands, or reasoning. " +
        "With outcome=\"blocked\": obstacle=\"outside-worktree\" freezes only when the cause is classified as a host-resource, network, model-provider, or credential failure. Missing tooling, missing optional services, and unrunnable commands are AI-repairable and are refused back to the session to resolve, substitute, or complete-and-recommend. Use obstacle=\"inside-worktree\" for code, test, plan, lint, type, merge, or review failures; Fusion also refuses that exit so the agent continues repairing in place. When this card's work is ALREADY DELIVERED or withdrawn and only a human may close the card, declare obstacle=\"outside-worktree\" together with operatorClose=true — that is the honest terminal exit: the card freezes as Blocked (OPERATOR_CLOSE_REQUIRED), stops being re-dispatched forever, and waits for an operator. Blocked is NOT a completion claim — it does not " +
        "trip the review/completion gates, auto-complete steps, or move implementation back into planning. Task-dependency blocks preserve worktree/" +
        "branch/step progress and park behind real dependency edges.",
      parameters: Type.Object({
        summary: Type.Optional(Type.String({
          description: "Optional summary of what was changed/fixed and what was verified (2-4 sentences). Used when outcome=\"completed\".",
        })),
        /*
        FNXC:TaskRecommendations 2026-08-08-05:02:
        Capture optional out-of-scope follow-ups only after every completion gate accepts.
        */
        recommendations: Type.Optional(Type.Array(Type.Object({
          id: Type.String(),
          title: Type.String(),
          description: Type.String(),
          /*
          FNXC:TaskRecommendations 2026-12-04-07:56 (refusal ownership, measured on RUFU-1169):
          `category` was a Type.Union of four Type.Literal values, which compiles to
          `anyOf: [{ const: ... }, ...]`. That layer's rejection text -- "must be equal to constant"
          followed by "must match a schema in anyOf" -- names NO admissible value, so a model that sent
          a near-miss category had no way to self-correct: the executor on RUFU-1169 resent the same
          payload four times, was refused four times before `execute` ever ran, and the session died
          there. The card kept a fully `done` step ledger yet sat in the planning lane with zero
          pre-merge gate rows, because a schema-level tool error is not a recoverable completion refusal.
          The refusal therefore moves to `validateCompletionRecommendations`, the one layer that states
          all four values ("each recommendation category must be improvement, feature, bug, or other")
          and whose refusal reaches the model as a tool result it can act on. This also makes `category`
          consistent with its three siblings in this same object, whose constraints (non-empty id/title/
          description, closed key set) were always enforced there and not in the schema. Safety is
          unchanged: the store write takes only the validated array, so an unknown category still cannot
          persist -- only the messenger changes, and the messenger now names the remedy.
          */
          category: Type.String({
            description: "Exactly one of: improvement | feature | bug | other. Any other value is refused and the task is NOT marked done; resend the same item with one of these four values.",
          }),
        }), { description: "For accepted completed outcomes when capture is enabled: submit at most the project cap of task-ready out-of-scope suggestions with unique stable ids, or [] when none qualify. When requireTaskRecommendations is enabled and the cap is positive, this field is mandatory, but a shorter list or [] is valid when relevance does not support more. At cap 0, omit this field; populated input is rejected. Never send for blocked/refused outcomes or include mandatory fixes, secrets, executable commands, or reasoning." })),
        /*
        FNXC:Lifecycle 2026-07-16-10:20:
        FN-8141 laundered a genuinely-impossible task into `done`: fn_task_done only expressed success, the bulk-completion
        gate refused it, the requeue budget re-ran the doomed task 5 times, and the only remaining affordance (skip every
        step) made `isTaskComplete()` return true so self-healing + the AI merger finalized an empty diff as done. The
        `blocked` outcome is the sanctioned honest exit: it parks the task `failed` (error `BLOCKED: <reason>`) without any
        completion claim, so laundering is never the cheapest path.
        */
        /*
        FNXC:TaskDoneVocabulary 2026-12-15-20:16 (RUFU-1388):
        `outcome` was a Type.Union of two Type.Literal arms, which compiles to
        `anyOf: [{ const: ... }, { const: ... }]`. The third-party argument validator rejects that shape
        with "must be equal to constant" per arm plus "must match a schema in anyOf" -- text naming NO
        admissible value -- and the validator is not Fusion-owned (measured and recorded in
        task-write-target.ts), so the vocabulary moved to the layer that can name it: a plain
        Type.String carrying the admissible set in its description (the shape `category` established on
        2026-12-04), refused fail-closed at the top of `execute` by the same vocabulary module. Safety
        is unchanged and now enforced explicitly: an off-list `outcome` is refused BEFORE the blocked
        branch and before every completion gate, so a typo can never fall through to a completion claim.
        */
        outcome: Type.Optional(Type.String({
          description: "Exactly one of: completed | blocked. Any other value is refused and the task is NOT marked done; resend the same call with one of these two values. \"completed\" (default) finishes the task; \"blocked\" honestly parks it as failed because the work cannot proceed. Use \"blocked\" instead of skipping steps + completing when you are stuck.",
        })),
        blockedBy: Type.Optional(Type.Array(Type.String(), {
          description: "When outcome=\"blocked\": Fusion task IDs (e.g. [\"FN-8145\"]) that must complete before this task can proceed. Task IDs become real dependency edges. Open GitHub PRs are not valid blockers.",
        })),
        /*
        FNXC:TaskDoneVocabulary 2026-12-15-20:16 (RUFU-1388):
        `obstacle` carried the same const-gated Type.Union shape as `outcome` and moved to the same
        naming layer. The handler compared `obstacle` to "outside-worktree" only, so an off-list string
        would have silently behaved as "inside-worktree"; the fail-closed guard at the top of `execute`
        refuses every value outside the two declared ones, and the `obstacle === undefined` refusal
        inside the blocked branch stays reachable exactly as before.
        */
        obstacle: Type.Optional(Type.String({
          description: "Exactly one of: outside-worktree | inside-worktree. Any other value is refused; resend the same call with one of these two values. Required when outcome=\"blocked\": outside-worktree freezes only classified host-resource, network, model-provider, or credential failures. Missing tooling, optional services, and unrunnable commands are repairable and refused back to the session; use inside-worktree for code/tests/plan/review.",
        })),
        /*
        FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
        The honest exit for "the work already landed (or was withdrawn) and only a human may retire this
        card". Measured 2026-10-12: eight such cards with no durable disposition were re-dispatched on
        every poll (63-2,038 agent-log rows each), each dispatch spending a session plus a slot of the
        global running-agent cap that throttles planning for ~326 waiting cards. The classifier cannot
        authorize this — no host/network/provider/credential signal is present in "already delivered" —
        and prose must never become admission evidence, so the DECISION is what authorizes the freeze:
        the parameter is the explicit declaration and no sentence is ever sniffed for it.
        */
        operatorClose: Type.Optional(Type.Boolean({
          description: "When outcome=\"blocked\" with obstacle=\"outside-worktree\": declares that this card's work is already delivered or withdrawn and ONLY an operator may close it. Freezes the card as Blocked with code OPERATOR_CLOSE_REQUIRED, stops all re-dispatch, and releases the shared capacity slot. Not for missing tooling, failing tests, or repairable work - those stay in the session.",
        })),

        reason: Type.Optional(Type.String({
          description: "Required when outcome=\"blocked\": concrete explanation of what is blocking the work and what is needed to unblock it.",
        })),
        blockedReport: Type.Optional(Type.Object({
          verifiedCondition: Type.Optional(Type.String()),
          stopReason: Type.Optional(Type.String()),
          unimplementedWork: Type.Optional(Type.String()),
          unblockCondition: Type.Optional(Type.String()),
        }, { description: "Optional safe operator report for an accepted outside-worktree block. State what was verified, why work stopped, what remains undone, and the precise unblock condition. Never include prompts, logs, stack traces, or credentials." })),
      }),
      /*
      FNXC:TaskDoneVocabulary 2026-12-15-20:16 (RUFU-1388):
      `outcome` and `obstacle` are declared as plain strings because the schema no longer const-gates
      them; the fail-closed guard below is what admits exactly the two values of each vocabulary, so the
      runtime type stays honest about what arrives while the guard keeps the admitted set closed.
      */
      execute: async (_id: string, params: { summary?: string; recommendations?: TaskRecommendation[]; outcome?: string; blockedBy?: string[]; obstacle?: string; operatorClose?: boolean; reason?: string; blockedReport?: { verifiedCondition?: string; stopReason?: string; unimplementedWork?: string; unblockCondition?: string } }) => {
        /*
        FNXC:CrossCardWriteAuth 2026-09-23-22:56:
        RUFU-281: `fn_task_done` is the terminal transition — bulk step completion, the completion blocker,
        review hand-off or the honest blocked park. Completing or parking ANOTHER card from this session is
        the highest-consequence version of the silent-drop defect, so a named foreign card is refused before
        the blocked branch and before any gate runs; nothing is written and the other card's status is intact.
        */
        const writeTargetRefusal = guardBoundWriteTarget(taskId, params, "fn_task_done");
        if (writeTargetRefusal) return writeTargetRefusal;
        /*
        FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): the completion summary is the single most-read
        piece of agent prose on a card — it is what the operator sees in the History tab and in the review
        hand-off. Refusal-feedback shape mirrors this file's existing `blocked` refusals (message text plus an
        `error` detail, no throw), because the terminal transition must not be attempted with text the
        operator cannot read: the agent rewrites the summary and calls `fn_task_done` again.
        */
        if (params.summary !== undefined) {
          const summaryFindings = findDisallowedAgentTextChars(params.summary);
          if (summaryFindings.length > 0) {
            const message = formatAgentTextRejection("summary", summaryFindings);
            return {
              content: [{ type: "text" as const, text: message }],
              details: { error: message, code: "AGENT_TEXT_CHARSET", disallowedCodePoints: summaryFindings.map((f) => f.codePoint) },
            };
          }
        }
        /*
        FNXC:TaskDoneVocabulary 2026-12-15-20:16 (RUFU-1388):
        Fail-closed admission for the two widened vocabularies, BEFORE the blocked branch and before
        every completion gate. An `outcome` that is neither exactly "completed" nor exactly "blocked"
        is refused here -- it can never fall through to the completion claim -- and an `obstacle` outside
        its two values is refused here, so a near-miss can never silently behave as "inside-worktree".
        The refusal is the file's existing shape (tool-result text plus an `error` detail, no throw), and
        the message names every admissible value so the caller repairs in one retry. Nothing is written
        and no step claim is consumed: the card sits exactly as it was, which is the state the session
        owner (the fn_task_done retry ladder and the stranded-completed sweep) already knows how to read.
        */
        if (params.outcome !== undefined && !isAdmissibleTaskDoneOutcome(params.outcome)) {
          const message = buildTaskDoneVocabularyRefusal("outcome", params.outcome, TASK_DONE_OUTCOME_VALUES);
          return {
            content: [{ type: "text" as const, text: message }],
            details: { error: message },
          };
        }
        if (params.obstacle !== undefined && !isAdmissibleTaskDoneObstacle(params.obstacle)) {
          const message = buildTaskDoneVocabularyRefusal("obstacle", params.obstacle, TASK_DONE_OBSTACLE_VALUES);
          return {
            content: [{ type: "text" as const, text: message }],
            details: { error: message },
          };
        }
        /*
        FNXC:Lifecycle 2026-07-16-10:20:
        FN-8141 — the blocked exit runs BEFORE every completion gate (completion blocker, verdict providers, worktree
        invariants, bulk-completion refusal). Blocked is not a completion claim, so none of those gates apply; parking
        `failed` with a `BLOCKED:` error + real dependency edges is the whole action. Steps keep their true statuses
        (no auto-done, no auto-skip) so a laundered "all steps skipped ⇒ complete" state can never form.
        */
        if (params.outcome === "blocked") {
          const reason = params.reason?.trim();
          if (!reason) {
            const message = "fn_task_done(outcome=\"blocked\") requires a non-empty `reason` describing what is blocking the work. Provide `reason` (and optional `blockedBy` task IDs) and call again.";
            return {
              content: [{ type: "text" as const, text: message }],
              details: { error: message },
            };
          }
          if (params.obstacle === undefined) {
            const message = "fn_task_done(outcome=\"blocked\") requires `obstacle` to be either \"outside-worktree\" or \"inside-worktree\". Re-issue the call with the origin declared explicitly.";
            return {
              content: [{ type: "text" as const, text: message }],
              details: { error: message },
            };
          }

          const blockedTask = await store.getTask(taskId);
          const rawBlockedBy = Array.from(
            new Set((params.blockedBy ?? []).map((id) => id.trim()).filter((id) => id.length > 0)),
          );
          /*
          FNXC:HonestBlockedExit 2026-08-02-23:59 (operator decision — FN-8728 vs PR #2398):
          Blocked exits classify on Fusion task dependencies ONLY. The FN-8700 file-claim/open-PR
          classification is removed: open PRs are never blockers, legacy pr:N refs are discarded,
          and reason prose never makes a block durable. Task deps become a durable failed park that
          requeues when dependencies complete; no deps remain repairable in the current executor.
          */
          const { taskIds: requestedBlockedByIds } = partitionBlockedByRefs(rawBlockedBy);
          /*
          FNXC:DependencyIntegrity 2026-08-20-17:27:
          A task-like blocker must resolve before it becomes a durable dependency edge. Missing or
          soft-deleted IDs are stale preflight evidence, not external work that can unblock itself;
          parking on one would retain an unshowable `FN-*` reference and create a retry loop.
          */
          let hasMissingTaskBlocker = false;
          for (const blockerId of requestedBlockedByIds) {
            try {
              const blocker = await store.getTask(blockerId, { includeDeleted: true });
              if (blocker.deletedAt) hasMissingTaskBlocker = true;
            } catch (error) {
              if (isTaskNotFoundError(error)) {
                hasMissingTaskBlocker = true;
                continue;
              }
              throw error;
            }
          }
          /*
          FNXC:TaskExecutionTaskCreation 2026-08-21-23:16:
          FN-125 treats a self-spawned blocker as a plan defect, not external work.
          Drop it before classification so an all-self-spawned list follows the no-dependency replan path.
          */
          const selfSpawnedBlockedByIds = hasMissingTaskBlocker
            ? []
            : (await Promise.all(requestedBlockedByIds.map(async (blockerId) => {
              const blocker = await store.getTask(blockerId);
              return blocker.sourceParentTaskId === taskId ? blockerId : null;
            }))).flatMap((blockerId) => blockerId ? [blockerId] : []);
          const blockedByIds = hasMissingTaskBlocker
            ? []
            : requestedBlockedByIds.filter((blockerId) => !selfSpawnedBlockedByIds.includes(blockerId));
          const hasDiscardedTaskBlocker = hasMissingTaskBlocker || selfSpawnedBlockedByIds.length > 0;
          if (selfSpawnedBlockedByIds.length > 0) {
            await store.logEntry(taskId, `Ignored self-spawned blockedBy task(s): ${selfSpawnedBlockedByIds.join(", ")}.`);
          }
          /*
          FNXC:ExternalBlock 2026-08-28-22:15:
          Dependency waits keep their established durable dependency park. With no dependency,
          classifyExternalObstacle is the sole freeze authority: an outside-worktree declaration
          cannot turn missing tooling or another unclassified, AI-repairable cause into durable state.

          FNXC:ExternalBlock 2026-08-28-22:39:
          A discarded stale or self-spawned dependency proves the blocked declaration itself is invalid.
          Refuse it into self-repair even when its reason separately matches a freezable host failure.
          */
          const classifiedObstacle = params.obstacle === "outside-worktree"
            ? classifyExternalObstacle(reason)
            : undefined;
          /*
          FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
          The closure declaration is checked FIRST and short-circuits the classifier, because the
          classifier is the authority for a *repairable machine condition* and this is not one. The
          dependency guards still apply: a card that names a live Fusion dependency belongs to the
          dependency park, and a declaration whose blockers were all discarded proves the declaration
          itself is unreliable (FNXC:ExternalBlock 2026-08-28-22:39).
          */
          const operatorClosure = params.operatorClose === true
            && params.obstacle === "outside-worktree"
            && blockedByIds.length === 0
            && !hasDiscardedTaskBlocker;
          if (operatorClosure) {
            await store.updateTask(taskId, buildOperatorClosurePatch({
              source: "agent-declaration",
              resume: {
                column: blockedTask.column,
                nodeId: blockedTask.effectiveNodeId,
                currentStep: blockedTask.currentStep,
                worktree: blockedTask.worktree,
                branch: blockedTask.branch,
              },
              message: reason,
              report: params.blockedReport,
            }), deps.getRunContextFor(taskId));
            await store.logEntry(
              taskId,
              `Terminal-until-human closure frozen (operator-closure/${OPERATOR_CLOSE_REQUIRED}); column, completed steps, worktree and branch retained. ${OPERATOR_CLOSURE_CLEAR_ACTION}`,
              undefined,
              deps.getRunContextFor(taskId),
            );
            await emitBoundedRunAudit(deps.store, {
              taskId,
              agentId: "executor",
              runId: generateSyntheticRunId("external-block", taskId),
              domain: "database",
              mutationType: "task:external-block-parked",
              target: taskId,
              metadata: {
                taskId,
                origin: "operator-closure",
                code: OPERATOR_CLOSE_REQUIRED,
                source: "agent-declaration",
                column: blockedTask.column,
                resumeNodeId: blockedTask.effectiveNodeId,
              },
            });
            await deps.persistTokenUsage(taskId);
            return {
              content: [{ type: "text" as const, text: `Task frozen as Blocked for operator closure (${OPERATOR_CLOSE_REQUIRED}). It is excluded from planning, execution, dispatch and re-dispatch until an operator clears it: ${OPERATOR_CLOSURE_CLEAR_ACTION}` }],
              details: {},
            };
          }
          if (blockedByIds.length === 0 && !hasDiscardedTaskBlocker && classifiedObstacle) {
            const externalBlock = {
              ...classifiedObstacle,
              message: reason,
              report: buildTaskExternalBlockReport(classifiedObstacle, params.blockedReport),
              source: "agent-declaration" as const,
              blockedAt: new Date().toISOString(),
              resume: {
                column: blockedTask.column,
                nodeId: blockedTask.effectiveNodeId,
                currentStep: blockedTask.currentStep,
                worktree: blockedTask.worktree,
                branch: blockedTask.branch,
              },
            };
            await store.updateTask(taskId, buildTaskExternalBlockPatch(externalBlock), deps.getRunContextFor(taskId));
            await store.logEntry(
              taskId,
              `External obstacle frozen (${externalBlock.origin}/${externalBlock.code}); resources and execution progress retained for Retry`,
              undefined,
              deps.getRunContextFor(taskId),
            );
            await emitBoundedRunAudit(deps.store, {
              taskId,
              agentId: "executor",
              runId: generateSyntheticRunId("external-block", taskId),
              domain: "database",
              mutationType: "task:external-block-parked",
              target: taskId,
              metadata: {
                taskId,
                origin: externalBlock.origin,
                code: externalBlock.code,
                source: externalBlock.source,
                column: blockedTask.column,
                resumeNodeId: externalBlock.resume.nodeId,
              },
            });
            await deps.persistTokenUsage(taskId);
            return {
              content: [{ type: "text" as const, text: "Task frozen as Blocked for human action. Column, completed steps, worktree, branch, capacity slot, and file-scope lease are retained; Retry will resume the interrupted workflow node." }],
              details: {},
            };
          }

          if (blockedByIds.length === 0) {
            const hint = detectRepairableObstacleHint(reason);
            const hintText = hint ? ` Detected AI-repairable obstacle hint: ${hint}.` : "";
            const message = `This obstacle is not authorized to freeze the card.${hintText} Continue repairing in place; fn_task_done(outcome="blocked") did not change the task. Repair ladder: (1) Resolve it — use an equivalent already available in this environment or install it with the project's own tooling. (2) Substitute — write the verification as an automated check in a runtime that is present and note the substitution in the completion summary. (3) Degrade and record — when the missing capability does not prevent the task objective, finish the achievable work, run checks that actually work, and record the deferred verification as a plain-prose recommendations entry at accepted fn_task_done(outcome="completed"); when recommendation capture is disabled, record it in the completion summary and fn_task_log. Only host-resource, network, model-provider, and credential failures freeze a card.`;
            return {
              content: [{ type: "text" as const, text: message }],
              details: { error: message },
            };
          }

          const classification = classifyBlockedExit(reason, blockedByIds);
          const thrashCount = countBlockedThrashHits(
            blockedTask.log,
            classification.thrashSignature,
          ) + 1;
          const thrashExhausted = thrashCount >= BLOCKED_THRASH_LIMIT;

          const parkError = thrashExhausted
            ? `BLOCKED: ${reason} [thrash-exhausted after ${thrashCount} identical durable blocks]`
            : `BLOCKED: ${reason}`;
          // Record blockedBy TASK ids as real dependency edges (union with existing).
          const mergedDependencies = blockedByIds.length > 0
            ? Array.from(new Set([...(blockedTask.dependencies ?? []), ...blockedByIds]))
            : undefined;
          const metaPatch = buildExternalBlockMetadataPatch(classification, thrashCount);
          const parkPatch = {
            status: "failed" as const,
            error: parkError,
            paused: false,
            pausedByAgentId: null,
            ...(mergedDependencies ? { dependencies: mergedDependencies } : {}),
            sourceMetadataPatch: metaPatch,
          };
          /*
          FNXC:DependencyRefusal 2026-11-19-00:30 (RUFU-552):
          A refusal here is about ONE half of the patch, so it must not take the park down with it. The
          retry drops the `dependencies` key and nothing else - one deterministic retry, no bisect and no
          local cycle detection, because `assertNoDependencyCycleImpl` stays the single authority over
          which edge closes a loop. The cost is stated to the agent rather than hidden: with no durable
          edge, the dependency-completion requeue has nothing to read.
          */
          let droppedBlockedByIds: string[] = [];
          try {
            await store.updateTask(taskId, parkPatch, deps.getRunContextFor(taskId));
          } catch (error) {
            const refused = dependencyRefusalResult("blocked-by dependency edges", error);
            // Not a board rule? Keep this exit's existing outage behavior, including propagation.
            if (!refused) throw error;
            droppedBlockedByIds = blockedByIds;
            const { dependencies: _refusedEdge, ...parkWithoutDependencies } = parkPatch;
            await store.updateTask(taskId, parkWithoutDependencies, deps.getRunContextFor(taskId));
          }
          /*
          FNXC:DependencyRefusal 2026-11-19-03:05 (RUFU-552):
          `blockedBy` in this row is read as "the durable edges this park recorded", which is what the
          dependency-completion requeue will act on. Reporting the REQUESTED ids after the store refused
          them would advertise an edge that does not exist on the row - the same invisible-state shape this
          card removes everywhere else, and one an operator cannot distinguish from a real edge. So the
          value is what persisted: the requested ids when the write took them, empty when the degradation
          withheld the whole `dependencies` key. The key set itself is unchanged, so the documented
          ids/outcomes-only contract for `task:execution-blocked-parked` still holds.
          */
          const recordedBlockedByIds = droppedBlockedByIds.length > 0 ? [] : blockedByIds;
          const droppedEdgeNote = droppedBlockedByIds.length > 0
            ? ` The blockedBy edge(s) ${droppedBlockedByIds.join(", ")} were refused because adding them would close a dependency cycle. `
              + "The card is still parked blocked, but with no durable dependency edge the dependency-completion requeue has nothing to read, "
              + "so this card may need a manual retry once the blocker finishes."
            : "";

          await store.logEntry(
            taskId,
            (thrashExhausted
              ? `${parkError} — durable external block thrash-exhausted (signature=${classification.thrashSignature}); parked failed, no auto-requeue`
              : droppedBlockedByIds.length > 0
                ? `${parkError} — parked failed (honest blocked exit; steps preserved); blockedBy dependency edge NOT recorded`
                : `${parkError} — recorded dependencies: ${blockedByIds.join(", ")} — parked failed (honest blocked exit; steps preserved)`)
              + droppedEdgeNote,
            undefined,
            deps.getRunContextFor(taskId),
          );
          await emitBoundedRunAudit(deps.store, {
            taskId,
            agentId: "executor",
            runId: generateSyntheticRunId("execution-blocked", taskId),
            domain: "database",
            mutationType: "task:execution-blocked-parked",
            target: taskId,
            metadata: {
              taskId,
              blockedBy: recordedBlockedByIds,
              hasReason: true,
              parkedAs: "failed",
              blockedClass: classification.class,
              thrashCount,
              thrashExhausted,
            },
          });
          await deps.persistTokenUsage(taskId);
          executorLog.log(
            `⛔ ${taskId} ${thrashExhausted
              ? `parked failed via blocked thrash-exhaustion (class=${classification.class})`
              : `parked failed via durable blocked exit (class=${classification.class}; blockedBy tasks: ${blockedByIds.join(", ")})`}`,
          );

          return {
            content: [{
              type: "text" as const,
              text: thrashExhausted
                ? "Task parked as blocked (failed) after repeated identical durable blocks — no further automatic retries. Resolve the blocking tasks before retrying."
                : droppedBlockedByIds.length > 0
                  ? `Task parked as blocked (failed). The blockedBy edge(s) ${droppedBlockedByIds.join(", ")} were refused: they would close a dependency cycle, so no durable dependency was recorded and the existing list is unchanged. The card stays parked blocked; because the durable edge is what requeues it, this card may need a manual retry once the blocker finishes. Steps left in their true statuses; no completion recorded.`
                  : `Task parked as blocked (failed). Recorded ${blockedByIds.length} blocking task dependency(ies); it will requeue once they complete. Steps left in their true statuses; no completion recorded.`,
            }],
            details: {},
          };
        }

        const task = await store.getTask(taskId);
        const completionBlocker = await deps.getTaskCompletionBlocker(task);
        if (completionBlocker) {
          return {
            content: [{
              type: "text" as const,
              text: `Cannot mark task done yet — ${completionBlocker}. Resolve the blocker before calling fn_task_done().`,
            }],
            details: {},
          };
        }

        /*
        FNXC:CompletionClaimEvidence 2026-12-03-09:23 (RUFU-484):
        Rung A only, against the worktree the session is standing in. A SHA that names no commit object is a
        fabricated citation and is refused back to the session so it can self-correct; a real commit is
        accepted even when it is on no integration ref, because that is what a branch looks like before a
        merge. `retry` (no repository, unreadable worktree) proceeds silently — door B re-checks whatever
        text actually got persisted.
        */
        if (params.summary?.trim()) {
          const claimEvidence = await enforceCompletionClaimEvidence({
            store,
            task,
            claimText: params.summary,
            repoDir: worktreePath,
            source: "claim-intake",
          }).catch(() => ({ disposition: "retry" as const, reason: "claim-guard-threw" }));
          if (claimEvidence.disposition === "held") {
            const message = `COMPLETION CLAIM REFUSED: ${claimEvidence.refusal.replace(`${COMPLETION_CLAIM_EVIDENCE_REFUSAL_PREFIX} `, "")}. Correct the claim or cite a real commit, then call fn_task_done() again.`;
            executorLog.error(`${taskId}: ${claimEvidence.refusal}`);
            return {
              content: [{ type: "text" as const, text: message }],
              details: { error: message, refusalClass: "completion-claim-evidence" },
            };
          }
        }

        const providerVerdict = await deps.evaluateTaskVerdictProviders(task, {
          summary: params.summary,
          source: "fn_task_done",
        });
        if (!providerVerdict.ok) {
          await store.logEntry(taskId, providerVerdict.message, undefined, deps.getRunContextFor(task.id));
          executorLog.error(`${taskId}: ${providerVerdict.message}`);
          return {
            content: [{ type: "text" as const, text: providerVerdict.message }],
            details: {
              error: providerVerdict.message,
            },
          };
        }

        const noOpMarker = parseNoOpCompletionMarker(params.summary);
        const invariantCheck = await deps.verifyWorktreeInvariants(task, worktreePath, true, {
          noOpCompletion: Boolean(noOpMarker),
          noOpCompletionReason: noOpMarker
            ? `verified ${noOpMarker.kind} completion sentinel${noOpMarker.canonicalId ? ` (${noOpMarker.canonicalId})` : ""}`
            : undefined,
        });
        if (!invariantCheck.ok) {
          const refusalMessage = `fn_task_done refused: ${invariantCheck.reason} — observed=${invariantCheck.observed}, expected=${invariantCheck.expected}`;
          await store.logEntry(taskId, refusalMessage, undefined, deps.getRunContextFor(task.id));
          executorLog.error(`${taskId}: fn_task_done refused (${invariantCheck.reason}) — observed=${invariantCheck.observed}, expected=${invariantCheck.expected}`);

          /*
          FNXC:WorkspaceFinalization 2026-08-21-08:46:
          A main-checkout edit belongs to the shared checkout owner, not the executor. Parking it on
          the first refusal preserves acquired workspace evidence and the retry budget; requeueing an
          agent cannot rewrite a shared checkout safely and previously created an identical loop.
          */
          if (invariantCheck.reason === "main_checkout_edit") {
            await store.updateTask(taskId, { status: "failed", error: refusalMessage });
            await store.logEntry(taskId, `${refusalMessage} — operator cleanup and Retry are required; executor retry budget preserved`, undefined, deps.getRunContextFor(task.id));
            return {
              content: [{ type: "text" as const, text: refusalMessage }],
              details: { error: refusalMessage },
            };
          }

          const priorRequeues = task.taskDoneRetryCount ?? 0;
          const nextRequeueCount = priorRequeues + 1;
          if (priorRequeues < MAX_TASK_DONE_REQUEUE_RETRIES) {
            await store.updateTask(taskId, {
              status: "queued",
              error: null,
              taskDoneRetryCount: nextRequeueCount,
              paused: false,
              pausedByAgentId: null,
              /*
              FNXC:LifecycleContainment 2026-12-19 (RUFU-1131):
              The invariant-check refusal (wrong_toplevel / wrong_branch / no_commits) is an automatic
              rebound. The measured git state describes the CURRENT session's checkout, never the
              card's recorded branch — so it cannot prove the card's worktree path is gone or that
              its branch holds zero commits over base. Nulling worktree/branch here erased checkout
              identity without proof; the pointers now survive, and the fresh execution session
              re-acquires or re-verifies against the live checkout.
              */
              sessionFile: null,
            });
            await store.logEntry(
              taskId,
              /*
              RUFU-1131 (2026-12-19): the rebound seam retains a governed card in its own lane, so
              this narration must not claim a lane move that no longer happens; the seam's own
              bounded History line carries the lane truth on retention and the move audit on a move.
              */
              `${refusalMessage} — requeued for a fresh execution session immediately (${nextRequeueCount}/${MAX_TASK_DONE_REQUEUE_RETRIES})`,
              undefined,
              deps.getRunContextFor(task.id),
            );
            await moveTaskToReboundLane(store, taskId, { preserveProgress: true });
            executorLog.log(`✗ ${taskId} failed invariant check — requeued for a fresh execution session (${nextRequeueCount}/${MAX_TASK_DONE_REQUEUE_RETRIES})`);
          } else {
            await store.updateTask(taskId, {
              status: "failed",
              error: refusalMessage,
              paused: false,
              pausedByAgentId: null,
              /*
              FNXC:LifecycleContainment 2026-12-19 (RUFU-1131): same pointer-preservation rule as the
              under-budget arm — a failed park must still name where the card's work lives, or the
              operator cannot Retry into the right checkout.
              */
              sessionFile: null,
            });
            await store.logEntry(taskId, `${refusalMessage} — invariant-check retry budget exhausted`, undefined, deps.getRunContextFor(task.id));
            await deps.persistTokenUsage(taskId);
            executorLog.log(`✗ ${taskId} failed invariant check`);
          }

          return {
            content: [{ type: "text" as const, text: refusalMessage }],
            details: {
              error: refusalMessage,
            },
          };
        }

        /*
        FNXC:WorkspaceFinalization 2026-12-04-04:50 (RUFU-653):
        The executor that OBSERVED the already-landed proof is the one that records it. The guard proves
        containment and the invariant check accepts on that proof, but neither leaves a durable fact a
        human can read later: the audit row is counts-only and no board surface reads run-audit. So one
        key-level episode and one History line are written here, immediately after the generic refusal gate
        and BEFORE anything downstream can fail, because an already-landed finding that a later invariant
        refuses still has to explain itself on the card.

        What is deliberately NOT written is landing provenance. `entry.landedSha`,
        `mergeDetails.workspaceLandedShas` and `mergeDetails.commitSha` belong to the merge lane, and
        recording a squash merge here that has not happened would outlive the guard that measured it - the
        next reader would take a containment measurement for a delivery record. Nor is this a delivery
        verdict: the reconcile-side discharge (`evaluateWorkspaceReconcileDischarge`) stays the only
        predicate allowed to settle a card's delivery, and it re-measures git for itself.
        */
        if (invariantCheck.mainCheckoutLanded) {
          await recordMainCheckoutLanded({
            store, taskId, task, proof: invariantCheck.mainCheckoutLanded,
            runContext: deps.getRunContextFor(task.id),
          });
        }

        const taskDoneRefusal = evaluateTaskDoneRefusal(task, params, codeReviewVerdicts);
        if (!taskDoneRefusal.ok) {
          const refusalMessage = taskDoneRefusal.message;
          await store.logEntry(taskId, refusalMessage, undefined, deps.getRunContextFor(task.id));
          executorLog.error(`${taskId}: fn_task_done refused (${taskDoneRefusal.refusalClass}) — ${taskDoneRefusal.reason}`);

          // FNXC:Lifecycle 2026-07-16-21:40: FN-8141 — stamp the skip-bypass taint marker so a
          // later skip-then-exit (in this or a requeued lifecycle) cannot auto-promote.
          const taintUpdate = skipBypassTaintUpdateForRefusal(taskDoneRefusal);
          const priorRequeues = task.taskDoneRetryCount ?? 0;
          const nextRequeueCount = priorRequeues + 1;
          if (priorRequeues < MAX_TASK_DONE_REQUEUE_RETRIES) {
            await store.updateTask(taskId, {
              status: "queued",
              error: null,
              taskDoneRetryCount: nextRequeueCount,
              ...taintUpdate,
              paused: false,
              pausedByAgentId: null,
              sessionFile: null,
            });
            await store.logEntry(
              taskId,
              `${refusalMessage} — requeued for a fresh execution session immediately (${nextRequeueCount}/${MAX_TASK_DONE_REQUEUE_RETRIES})`,
              undefined,
              deps.getRunContextFor(task.id),
            );
            await moveTaskToReboundLane(store, taskId, { preserveProgress: true });
            executorLog.log(`✗ ${taskId} fn_task_done refusal (${taskDoneRefusal.refusalClass}) — requeued for a fresh execution session (${nextRequeueCount}/${MAX_TASK_DONE_REQUEUE_RETRIES})`);
          } else {
            await store.updateTask(taskId, {
              status: "failed",
              error: refusalMessage,
              ...taintUpdate,
              paused: false,
              pausedByAgentId: null,
              sessionFile: null,
            });
            await store.logEntry(taskId, `${refusalMessage} — fn_task_done refusal retry budget exhausted`, undefined, deps.getRunContextFor(task.id));
            await deps.persistTokenUsage(taskId);
            executorLog.log(`✗ ${taskId} fn_task_done refusal (${taskDoneRefusal.refusalClass})`);
          }

          return {
            content: [{ type: "text" as const, text: refusalMessage }],
            details: {
              error: refusalMessage,
              refusalClass: taskDoneRefusal.refusalClass,
            },
          };
        }

        // Merge per-task effective workflow settings (U3, KTD-3) so the
        // planOnlyScopeLeakEnforcement read in evaluateTaskDoneScopeLeak picks up
        // workflow values. Behavior-inert by default.
        const settings = await mergeEffectiveSettings(store, task, await store.getSettings());
        const scopeLeakCheck = await deps.evaluateTaskDoneScopeLeak(task, worktreePath, promptContent, settings, audit)
          .catch((error: unknown) => {
            const errorMessage = error instanceof Error ? error.message : String(error);
            executorLog.warn(`${taskId}: scope-leak guard failed open: ${errorMessage}`);
            return { blocked: false } as const;
          });
        if (scopeLeakCheck.blocked) {
          await store.logEntry(taskId, `[scope-leak] blocked fn_task_done: ${scopeLeakCheck.message}`, undefined, deps.getRunContextFor(task.id));
          return {
            content: [{ type: "text" as const, text: scopeLeakCheck.message }],
            details: {
              error: scopeLeakCheck.message,
            },
          };
        }

        const maximumRecommendations = settings.maxRecommendationsPerTask ?? 3;
        /*
        FNXC:TaskRecommendations 2026-08-19-13:05:
        Required mode is an explicit evaluation contract, not a quota. Refuse only an omitted array at the live accepted-completion boundary; valid empty, short, and at-cap arrays remain quality-first outcomes.
        */
        if (settings.requireTaskRecommendations === true && maximumRecommendations > 0 && params.recommendations === undefined) {
          const message = `Cannot mark task done yet — project policy requires an explicit recommendations array when maxRecommendationsPerTask is ${maximumRecommendations}. Send relevant recommendations or recommendations: [] and call fn_task_done() again.`;
          return {
            content: [{ type: "text" as const, text: message }],
            details: { error: message },
          };
        }
        const completionRecommendations = params.recommendations === undefined
          ? undefined
          : validateCompletionRecommendations(params.recommendations, maximumRecommendations);
        if (typeof completionRecommendations === "string") {
          return {
            content: [{ type: "text" as const, text: `Cannot mark task done yet — ${completionRecommendations}.` }],
            details: { error: completionRecommendations },
          };
        }

        if (noOpMarker) {
          const completion = await deps.finalizeAcceptedNoOpCompletion({
            task,
            marker: noOpMarker,
            summary: params.summary?.trim() || `${noOpMarker.kind.toUpperCase()}: ${noOpMarker.reason}`,
            recommendations: completionRecommendations,
            onDone,
          });
          if (!completion.completed) {
            return {
              content: [{ type: "text" as const, text: "Cannot mark task done because completion handoff was interrupted." }],
              details: { error: "no-op-completion-interrupted" },
            };
          }
          const successMessage = completion.hardPauseActive
            ? "Task marked complete. Completion handoff deferred until pause is cleared."
            : params.summary
              ? "Task marked complete with summary. All steps done. Moving to in-review."
              : "Task marked complete. All steps done. Moving to in-review.";
          return { content: [{ type: "text" as const, text: successMessage }], details: {} };
        }

        onDone();

        // Mark all pending/in-progress steps as done
        for (let i = 0; i < task.steps.length; i++) {
          if (task.steps[i].status !== "done" && task.steps[i].status !== "skipped") {
            await store.updateStep(taskId, i, "done");
          }
        }
        // FN-4106: preserve the original completion summary on workflow-step reruns.
        const newSummary = params.summary?.trim();
        if (newSummary) {
          const currentTask = await store.getTask(taskId);
          const existingSummary = currentTask.summary?.trim();
          const hasRunWorkflowSteps = (currentTask.workflowStepResults?.length ?? 0) > 0;
          const rerunSuffix = `---\nRerun after workflow step revision:\n${newSummary}`;

          if (existingSummary && hasRunWorkflowSteps && !existingSummary.endsWith(rerunSuffix)) {
            await store.updateTask(taskId, {
              summary: `${currentTask.summary}\n\n${rerunSuffix}`,
            });
            await store.logEntry(taskId, "fn_task_done summary appended to existing summary (workflow-step rerun)", undefined, deps.getRunContextFor(taskId));
          } else if (!existingSummary || !hasRunWorkflowSteps) {
            await store.updateTask(taskId, { summary: params.summary });
          }
        }
        // FNXC:TaskRecommendations 2026-08-08-05:02: write only after every completion gate accepts; retries replace the list deterministically.
        if (completionRecommendations !== undefined) {
          await store.updateTask(taskId, { recommendations: completionRecommendations });
        }
        const hardPauseActive = Boolean(settings.globalPause);
        // Task-level pause prevents new work from starting, not completion of
        // in-flight work. Always clear it on explicit agent completion so the
        // board cannot strand a completed task in a paused state.
        await store.updateTask(taskId, {
          paused: false,
          pausedByAgentId: null,
          status: null,
          // FNXC:Lifecycle 2026-07-16-21:40: FN-8141 — an ACCEPTED explicit fn_task_done is the
          // honest completion signal (covers the PREMISE STALE skip-then-done flow); clear any
          // skip-bypass taint so a subsequent auto-promotion path is not blocked.
          bulkCompletionRefusalAt: null,
        });
        await store.logEntry(taskId, "Task marked done by agent", undefined, deps.getRunContextFor(taskId));
        const latestTask = await store.getTask(taskId);
        let latestColumn = latestTask.column;
        if (latestColumn === await resolveReboundColumnFor(store, taskId)) {
          await store.logEntry(
            taskId,
            hardPauseActive
              ? "fn_task_done called while task was in todo during pause — promoting to in-progress for deferred completion handoff"
              : "fn_task_done called while task was in todo — promoting to in-progress before completion handoff",
            undefined,
            deps.getRunContextFor(taskId),
          );
          /* FNXC:WorkflowResolvedColumns 2026-07-30-21:40: census-invisible moveTask DESTINATION, and `latestColumn` must be set from the SAME resolved value or the check below it compares against a lane the card is not in. */
          const wipTarget = await resolveWipTargetForTask(store, taskId);
          await store.moveTask(taskId, wipTarget);
          latestColumn = wipTarget;
        }

        /*
        FNXC:WorkflowResolvedColumns 2026-07-31-09:20 (fleet: executor lifecycle roles):
        The completed-task watchdog arms when the card is in its IMPLEMENTATION lane. Naming
        `in-progress` literally meant a renamed wip column never armed it — a watchdog that
        silently never fires, on exactly the boards this program converted. The branch directly
        above already resolves that lane through `resolveWipTargetForTask`; this asks the same
        question of the same resolver rather than of an id.
        */
        if (latestColumn === await resolveWipTargetForTask(store, taskId) && !hardPauseActive) {
          deps.scheduleCompletedTaskWatchdog(taskId, "fn_task_done");
        }

        const successMessage = hardPauseActive
          ? "Task marked complete. Completion handoff deferred until pause is cleared."
          : params.summary
          ? "Task marked complete with summary. All steps done. Moving to in-review."
          : "Task marked complete. All steps done. Moving to in-review.";
        return {
          content: [{ type: "text" as const, text: successMessage }],
          details: {},
        };
      },
    };
}
