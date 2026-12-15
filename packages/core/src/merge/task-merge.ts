import { isBranchGroupMemberLanded } from "../branch/branch-group-completion.js";
import { mergeLaneDeclineRemedy, type MergeLaneDeclineCode } from "./merge-lane-decline.js";
/*
FNXC:TaskBranchTargetGuard 2026-11-05-18:40 (RUFU-702):
The task-branch ref-shape predicate is shared with the default-branch landing-proof door so the merge-target
resolver and the delivery door can never disagree about what counts as a Fusion task branch. One-directional
import: `default-branch-landing-proof.ts` reads only `../types.js`, so this edge closes no cycle.
*/
import { isFusionTaskBranchRefName } from "./default-branch-landing-proof.js";
import { taskHasManualOpenPullRequest } from "../tasks/task-helpers.js";
import type { BranchGroup, Settings, Task, WorkflowStepResult } from "../types.js";
import type { MergeContentDescriptor } from "./merge-content-descriptor.js";
import { evaluatePreMergeAdmissionDecision, evaluatePreMergeApprovals } from "./pre-merge-approval.js";
import { readOutsideWorkflowClosure } from "../workflows/closure-disposition.js";
/* FNXC:HumanMergeApproval 2026-09-17-18:09: FN-514's per-card delivery lock is a merge-door predicate like every other gate. */
import { getHumanMergeApprovalBlocker, type HumanMergeApprovalEvidence } from "./human-merge-approval.js";
import { isArchivedRemediationCarrier } from "../workflows/workflow-step-results.js";
/* FNXC:ZeroCommitLandingProof 2026-09-25-12:05 (RUFU-274): the durable zero-commit refusal is a merge-door gate like every other one. */
import { getUncommittedWorkHoldBlocker, isZeroCommitWorkspaceLandPark } from "./zero-commit-landing-proof.js";
/* FNXC:ReviewGatePark 2026-12-10-11:55 (RUFU-1405): the closure discharge consumes the SAME literal the engine producer writes — a re-typed sentence on the matching side is the drift AGENTS.md → RefusalOwnership forbids. */

export interface LandedMemberReviewAdvisory {
  taskId: string;
  workflowStepId: string;
  workflowStepName: string;
  status: WorkflowStepResult["status"];
  verdict?: WorkflowStepResult["verdict"];
  notes?: string;
  findings: NonNullable<WorkflowStepResult["findings"]>;
}

/**
 * FNXC:SharedBranchPromotionAdvisories 2026-08-08-01:58:
 * FN-8823 requires manual group promotion to expose non-clean, pre-merge code
 * review output from every landed member. Derive this ephemeral summary from
 * task rows rather than copying reviewer prose into branch-group persistence.
 */
export function collectLandedMemberReviewAdvisories(
  tasks: Array<Pick<Task, "id" | "mergeDetails" | "workflowStepResults">>,
  group: Pick<BranchGroup, "branchName">,
): LandedMemberReviewAdvisory[] {
  const seen = new Set<string>();
  const advisories: LandedMemberReviewAdvisory[] = [];
  for (const task of tasks) {
    if (!isBranchGroupMemberLanded(task, group)) continue;
    for (const result of task.workflowStepResults ?? []) {
      const isPreMergeCodeReview = (result.phase ?? "pre-merge") === "pre-merge" && result.reviewKind !== "plan";
      const nonClean = result.status === "advisory_failure"
        || result.status === "failed"
        || result.verdict === "APPROVE_WITH_NOTES";
      if (!isPreMergeCodeReview || result.status === "pending" || !nonClean) continue;
      const findings = result.findings ?? [];
      const key = JSON.stringify([task.id, result.workflowStepId, result.status, result.verdict, result.notes, findings]);
      if (seen.has(key)) continue;
      seen.add(key);
      advisories.push({
        taskId: task.id,
        workflowStepId: result.workflowStepId,
        workflowStepName: result.workflowStepName,
        status: result.status,
        verdict: result.verdict,
        notes: result.notes,
        findings,
      });
    }
  }
  return advisories.sort((left, right) =>
    left.taskId.localeCompare(right.taskId)
    || left.workflowStepId.localeCompare(right.workflowStepId)
    || left.workflowStepName.localeCompare(right.workflowStepName));
}

export interface MergeTargetResolution {
  branch: string;
  source: "task-base-branch" | "task-branch-context" | "branch-group-integration" | "project-default" | "legacy-main";
  /**
   * When the resolver rejects a candidate (e.g. baseBranch points at a sibling
   * `fusion/fn-*` branch), this records the rejected value and the reason. The
   * merger uses this to emit an audit event so the steering bug is observable
   * in the run-audit timeline rather than failing silently.
   */
  rejected?: {
    branch: string;
    source: "task-base-branch" | "task-branch-context" | "branch-group-integration";
    reason: "fusion-sibling-branch";
  };
}

export interface MergeTargetResolverOptions {
  projectDefaultBranch?: string;
  legacyFallbackBranch?: string;
  branchGroup?: Pick<BranchGroup, "branchName"> | null;
}

/**
 * Sibling task branches MUST NOT be used as merge targets.
 * They are start-point/rebase anchors, not destinations: landing a squash onto
 * a sibling branch strands the commit on a feature ref instead of advancing
 * the project integration branch (root cause of FN-5233/FN-5530 lost-on-main).
 *
 * FNXC:TaskBranchTargetGuard 2026-11-05-18:40 (RUFU-702):
 * The pattern used to be `^fusion/fn-`, which silently limited this guard to `FN-` boards. On an
 * `RUFU-` board the resolver therefore handed RUFU-294 the SIBLING branch `fusion/rufu-293` as its merge
 * target (`mergeTargetSource: "task-base-branch"`), the lane advanced that ref, and the card finalized
 * `done` on a commit that is not on `main` and whose named files do not exist on `main`. The shape is now
 * board-prefix independent: `fusion/<BOARD-PREFIX>-<number>` plus the `-stranded` recovery-ref family,
 * from the shared `isFusionTaskBranchRefName` predicate the landing-proof door also reads, so the
 * resolver and the door cannot disagree about what a task branch is. `fusion/groups/<slug>` stays a
 * sanctioned intermediate (it has a second path segment) and a human branch that merely shares the
 * prefix (`fusion/release-1.0`) keeps its current behavior.
 *
 * `deriveTaskIdFromFusionBranch` in `packages/engine/src/execution/branch-conflicts.ts` stays FN-only by
 * operator ruling — its consumers gate git DELETION, and widening it grants reclaim authority rather
 * than restoring information. This guard only ever REFUSES a target and falls through to the project
 * default, so widening it restores information without granting any destructive authority.
 */
export function isFusionSiblingBranch(branch: string): boolean {
  return isFusionTaskBranchRefName(branch);
}

/**
 * Resolves a task's effective auto-merge behavior.
 * Explicit per-task values (`true`/`false`) take precedence over the global
 * setting; when `task.autoMerge` is `undefined`, falls back to
 * `settings.autoMerge`. `autoMergeProvenance` is metadata used by legacy-stamp
 * remediation; this resolver intentionally keys only on the value.
 */
export function resolveEffectiveAutoMerge(
  task: Pick<Task, "autoMerge">,
  settings: Pick<Settings, "autoMerge">,
): boolean {
  return task.autoMerge ?? settings.autoMerge;
}

/**
 * FNXC:SharedBranchMemberHold 2026-08-08-01:58:
 * FN-8823 supersedes the prior member-integration exemption under project Off.
 * An explicit task On opts in; otherwise the operator's project-level Off holds
 * every member, including mission, legacy, inherited, and unset values. With
 * project On, only a user-authored task Off is a hold; engine-authored false
 * values retain the live intermediate-group fast path.
 */
export function hasSharedBranchMemberAutoMergeHold(
  task: Pick<Task, "autoMerge" | "autoMergeProvenance">,
  settings: Pick<Settings, "autoMerge">,
): boolean {
  if (task.autoMerge === true) return false;
  if (settings.autoMerge === false) return true;
  return hasUserAutoMergeHold(task);
}

/** Returns whether an explicit task-level user Off is present. */
export function hasUserAutoMergeHold(
  task: Pick<Task, "autoMerge" | "autoMergeProvenance">,
): boolean {
  return task.autoMerge === false && task.autoMergeProvenance === "user";
}

/**
 * FNXC:SharedBranchMemberHold 2026-08-09-21:41:
 * FN-8910 narrows the FN-8823 project-Off consent arm after FN-8863 exposed
 * that it also reached remediation. Remediation reopens implementation; it
 * never merges. The broad shared-member hold remains the merge-admission
 * contract in merge-runner, project-engine, and self-healing, so only an
 * operator-authored task-level Off may fence shared and standalone remediation.
 * This preserves the merge checkpoint while allowing review findings to be fixed.
 */
export function hasPreMergeRemediationAutoMergeHold(
  task: Pick<Task, "autoMerge" | "autoMergeProvenance" | "branchContext">,
  _settings: Pick<Settings, "autoMerge">,
): boolean {
  return hasUserAutoMergeHold(task);
}

/**
 * Gate for auto-merge *processing* (engine enqueue + self-healing sweeps).
 * Additive relative to the global setting: when `settings.autoMerge` is on,
 * every task flows through — tasks with an explicit `autoMerge: false` are
 * parked as `manual-required` downstream by the merger, not silently skipped
 * here. When the global setting is off, only tasks with a per-task
 * `autoMerge: true` value proceed; legacy stamp provenance is surfaced and
 * reconciled separately. Distinct from
 * `resolveEffectiveAutoMerge`, which resolves the effective boolean and would
 * (incorrectly for processing gates) starve the manual-required parking path.
 *
 * FNXC:PrAutoMergeGate 2026-06-28-00:33:
 * FN-7182: a dashboard-created open PR is a human handoff, so exclude it from all automatic merge processing and self-healing recovery until the human merges or closes the PR.
 * This mirrors the `autoMerge:false` in-review gate while preserving manual Merge PR/manual done paths and pipeline PRs without `manual: true`.
 * Shared-branch member integration still bypasses this function only through
 * `isLiveSharedBranchGroupMemberIntegration(task, group, defaultBranch)`: its
 * live group branch must be a distinct intermediate target. Group-to-default
 * promotion remains gated separately.
 */
export function allowsAutoMergeProcessing(
  task: Pick<Task, "autoMerge" | "prInfo" | "prInfos">,
  settings: Pick<Settings, "autoMerge">,
): boolean {
  return (settings.autoMerge !== false || task.autoMerge === true) && !taskHasManualOpenPullRequest(task);
}

// Resolves group → default-branch PROMOTION auto-merge. See resolveEffectiveAutoMerge for the per-task member→group-integration step; the two are distinct and must not be conflated.
export function resolveEffectiveGroupAutoMerge(
  group: Pick<BranchGroup, "autoMerge">,
  settings: Pick<Settings, "autoMerge">,
): boolean {
  return group.autoMerge ?? settings.autoMerge;
}

/**
 * Shared-branch-group members perform a soft pre-integration step:
 * member branch → shared group branch. Under project auto-merge On, inherited
 * and engine-authored false values remain exempt while user Off holds. Under
 * project Off, `hasSharedBranchMemberAutoMergeHold` holds every non-opted-in
 * member; shared-branch → default promotion remains separately gated.
 */
export function isSharedBranchGroupMemberIntegration(
  task: Pick<Task, "branchContext">,
): boolean {
  return task.branchContext?.assignmentMode === "shared"
    && Boolean(task.branchContext.groupId?.trim());
}

/**
 * FNXC:AutoMergeHold 2026-07-09-16:42:
 * FN-7750 / Runfusion#1980: the `autoMerge:false` exemption for shared-branch members is valid only while the branch group is live. Missing, finalized, abandoned, or dissolved groups must degrade to the standalone manual-hold path so operator Merge & Close control is honored regardless of whether the task was API-, user-, or engine-created.
 *
 * FNXC:BranchGroupAutoMergeGate 2026-08-03-23:17:
 * Runfusion/Fusion#3324 requires human release controls to apply whenever a
 * shared-group member would land on the resolved default branch. Only a live,
 * nonblank intermediate branch distinct from that default may bypass
 * `autoMerge:false`; shape-only callers must keep using
 * `isSharedBranchGroupMemberIntegration` so stale members remain excluded from
 * solo finalization.
 */
export function isLiveSharedBranchGroupMemberIntegration(
  task: Pick<Task, "branchContext">,
  group: Pick<BranchGroup, "status" | "branchName"> | null | undefined,
  projectDefaultBranch?: string,
): boolean {
  const groupBranch = group?.branchName?.trim();
  const defaultBranch = projectDefaultBranch?.trim() || "main";
  return isSharedBranchGroupMemberIntegration(task)
    && group?.status === "open"
    && Boolean(groupBranch)
    && groupBranch !== defaultBranch;
}

export function resolveTaskMergeTarget(
  task: Pick<Task, "baseBranch" | "branchContext">,
  options: MergeTargetResolverOptions = {},
): MergeTargetResolution {
  let rejected: MergeTargetResolution["rejected"];

  const configuredBase = task.baseBranch?.trim();
  if (configuredBase) {
    if (isFusionSiblingBranch(configuredBase)) {
      rejected = { branch: configuredBase, source: "task-base-branch", reason: "fusion-sibling-branch" };
    } else {
      return { branch: configuredBase, source: "task-base-branch" };
    }
  }

  const branchGroupBranch = task.branchContext?.assignmentMode === "shared"
    ? options.branchGroup?.branchName?.trim()
    : undefined;
  if (branchGroupBranch) {
    if (isFusionSiblingBranch(branchGroupBranch)) {
      rejected = rejected ?? {
        branch: branchGroupBranch,
        source: "branch-group-integration",
        reason: "fusion-sibling-branch",
      };
    } else {
      return { branch: branchGroupBranch, source: "branch-group-integration", rejected };
    }
  }

  const inheritedBase = task.branchContext?.inheritedBaseBranch?.trim();
  if (inheritedBase) {
    if (isFusionSiblingBranch(inheritedBase)) {
      rejected = rejected ?? { branch: inheritedBase, source: "task-branch-context", reason: "fusion-sibling-branch" };
    } else {
      return { branch: inheritedBase, source: "task-branch-context", rejected };
    }
  }

  const projectDefault = options.projectDefaultBranch?.trim();
  if (projectDefault) {
    return { branch: projectDefault, source: "project-default", rejected };
  }

  const legacyFallback = options.legacyFallbackBranch?.trim() || "main";
  return { branch: legacyFallback, source: "legacy-main", rejected };
}

/*
 * FNXC:ApprovalHold 2026-07-09-00:00:
 * FN-7736: two distinct mechanisms park a task on a pending human approval —
 * (1) the triage plan-approval gate sets `task.status === "awaiting-approval"`
 * (already a HARD_BLOCKING_TASK_STATUSES member below), and (2) a gated tool
 * call parks a RUNNING task via `pauseForApproval` -> `store.pauseTask(id,
 * true, ...)`, which historically only set `paused:true` with no durable
 * `pausedReason`, so recovery/oversight code keying on `pausedReason` could
 * not recognize it and at least one sweep (self-healing's
 * `autoReboundPausedScopeDecay`) could rebound the held task back to `todo`
 * before the operator ever decided. `AWAITING_APPROVAL_PAUSE_REASON` is the
 * canonical, durable marker both `executor.ts` and `agent-heartbeat.ts`
 * `pauseForApproval` now stamp via `TaskStore.pauseTask`'s `pausedReason`
 * option, and `isTaskBlockedOnApproval` is the single shared predicate core
 * and engine code must consult before rebounding, requeuing, resuming,
 * re-planning, or otherwise advancing a task — it must return `true` for
 * EITHER hold shape so callers never have to special-case which mechanism
 * parked the task.
 */
export const AWAITING_APPROVAL_PAUSE_REASON = "awaiting-approval";

/**
 * Returns true when `task` is blocked on a pending human approval decision,
 * via either hold mechanism (see FNXC:ApprovalHold above). Every automated
 * recovery (self-healing) and oversight (planner overseer) path must treat
 * `true` as "take no lifecycle-advancing action on this task".
 */
export function isTaskBlockedOnApproval(
  task: Pick<Task, "paused" | "pausedReason" | "status">,
): boolean {
  if (task.paused === true && task.pausedReason === AWAITING_APPROVAL_PAUSE_REASON) return true;
  return task.status === "awaiting-approval";
}

/*
FNXC:HumanPlanApproval 2026-09-15-06:24:
FN-408's execution-entry fence is `isTaskBlockedOnHumanPlanApproval`, which lives in
`planner/human-plan-approval.ts` and is deliberately NOT imported here. Two reasons:

1. Semantics: `isTaskBlockedOnApproval` above also guards PLANNING continuation dispatch
   (in-process-runtime). Folding the per-card human requirement into it would stop the planner and
   the reviewer from ever producing the plan the operator is supposed to validate, so the card could
   never become decidable. The two predicates must stay separate.
2. Bundling: this module's exports are consumed by the dashboard's browser bundle, while
   `planner/human-plan-approval.ts` transitively imports `planner/plan-approval.ts` and its
   top-level `node:crypto`. Importing it here pulls `node:crypto` into the browser graph and breaks
   the dashboard build — measured on 2026-09-15. The browser mirror in
   `packages/dashboard/app/utils/reviewBudgetApproval.ts` exists for exactly this reason.
*/

export const HARD_BLOCKING_TASK_STATUSES = new Set([
  "failed",
  // ── User-attention / awaiting-handoff states ─────────────────────────
  "awaiting-inspection",
  "awaiting-user-review",
  "awaiting-approval",       // triage spec awaiting user approval
  // ── Active merge in-flight ───────────────────────────────────────────
  "merging",
  "merging-pr",
  // ── Re-planning / triage states (scope not finalized) ────────────────
  // A task in planning/triage hasn't finalized its scope yet — letting it
  // merge skips the work the user moved it back to plan. Same for the legacy
  // "specifying" alias migrated to "planning" in db.ts.
  "planning",
  "specifying",
  "needs-replan",            // scheduler/executor/triage signaled re-plan
  // ── Mission-level validation in flight ───────────────────────────────
  "mission-validation",
  // ── Abnormal termination — defensive guard ───────────────────────────
  // Task was killed by the stuck detector. If it surfaces in in-review,
  // it needs investigation, not auto-merge.
  "stuck-killed",
]);

export const SCHEDULER_TRANSIENT_STATUSES = new Set([
  // scheduler placed the task in line; not finalized
  "queued",
]);

export const BLOCKING_TASK_STATUSES = new Set([
  ...HARD_BLOCKING_TASK_STATUSES,
  ...SCHEDULER_TRANSIENT_STATUSES,
]);

const NON_TERMINAL_STEP_STATUSES = new Set([
  "pending",
  "in-progress",
]);

/*
FNXC:MergeBlockerReasons 2026-08-26-11:40:
The RULE behind the "task has incomplete steps" blocker, exported so a caller can ask the question
instead of matching the sentence.

`merge-confirmed-finalize.ts` carved out one case — a no-op merge with no landed commit whose work is
unfinished must fall through to stale-merge cleanup rather than consume the run — by comparing the
blocker reason with `===` against that exact string. The merge-authority work then made refusals more
informative, so a card in an error state reports `task is marked 'failed': … task has incomplete
steps`. Same meaning, different sentence, and the carve-out silently stopped applying: a filter
pinned to "subject is exactly Invoice" once invoices began arriving as "Invoice — March 2026".

A blocker MESSAGE is written for an operator to read and will be reworded again. The condition it
describes is what callers actually mean, so give them that.
*/
export function hasNonTerminalSteps(task: Pick<Task, "steps">): boolean {
  return (task.steps ?? []).some((step) => NON_TERMINAL_STEP_STATUSES.has(step.status));
}

const NON_TERMINAL_WORKFLOW_STATUSES = new Set<WorkflowStepResult["status"]>([
  "pending",
]);

/*
FNXC:RequiredPreMergeSteps 2026-08-22-22:40 (FN-9191 wedge):
"An enabled pre-merge gate has not produced a result yet" is a NOT-YET condition, not a
failure. FN-9191 proved the difference is load-bearing: the in-review auto-merge sweep
enqueued the card ~2s after `fn_task_done`, BEFORE the graph started its own Code Review
node, so the door correctly refused — and the auto-merge error path then parked the card
`status:"failed"` as a non-conflict failure. Code Review completed and APPROVED 2 minutes
later, but every subsequent merge (including the graph's own merge node) then failed with
`task is marked 'failed'`. A correct refusal became a permanent wedge.

The blocker message is exported so merge doors can throw the typed error below instead of a
bare `Error`, and so the auto-merge error path can classify it as a deferral rather than a
terminal park.
*/
export const PRE_MERGE_STEPS_NOT_RUN_BLOCKER =
  "task has enabled pre-merge workflow steps that never ran";

/*
FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577):
The fail-closed refusal for a card whose step plan cannot be read lives in the browser-safe leaf
merge/unparsable-plan-blocker.ts (the dashboard bundle needs the predicate as a value and aliases the
core root to the types leaf - the stale-content-blocker.ts precedent), and is re-exported here so every
existing import path resolves to the same binding. A card whose steps could not be parsed has NOT
proven its steps done, so it must not merge as if they could - and the sentence must not collide with
the unrun-gate family: `isPreMergeStepsNotRunBlocker` compares with `===` and the wrap-aware
classifier matches by `includes`, so this is a distinct constant that neither predicate can mistake
for the deferrable gate sentence.
*/
import { UNPARSABLE_STEP_PLAN_BLOCKER } from "./unparsable-plan-blocker.js";
export { UNPARSABLE_STEP_PLAN_BLOCKER, isUnparsableStepPlanBlocker } from "./unparsable-plan-blocker.js";

/*
FNXC:StaleContentBlockerLeaf 2026-12-13-14:01 (RUFU-1066):
The stale-content blocker sentence and its classifier moved to the browser-safe leaf
merge/stale-content-blocker.ts (the dashboard bundle needs them as values and aliases the core root to
the types-only leaf). Re-exported here so every existing import path - core index.ts, index.gate.ts,
engine barrels, relative core imports - keeps resolving to the same binding.
*/
import { STALE_CONTENT_APPROVAL_BLOCKER } from "./stale-content-blocker.js";
export { STALE_CONTENT_APPROVAL_BLOCKER, isStaleContentApprovalBlocker } from "./stale-content-blocker.js";

/*
FNXC:MergeLaneDecline 2026-11-24-20:29 (RUFU-604):
The refusal now names its reason code and its remedy, because the bare sentence could not tell an operator
what to DO. `stale-content` measured as one sentence in two git shapes - RUFU-558's reviewed `9d51254ead` IS
an ancestor of tip `df1f59956a`, so re-reviewing the new commits is the remedy; RUFU-760's `5e173f47ba` is
NOT an ancestor of `0034d0cb97`, so the branch has to be reconciled first - and an operator reading the old
wording got the same four words for both.

THE CANONICAL SENTENCE STAYS THE SUFFIX, and that is a hard constraint rather than a style preference: four
production sites and three merge doors classify this blocker through `isStaleContentApprovalBlocker`, which
matches on `endsWith`. Prefixing is therefore the only safe direction to write in - editing the tail would
silently disable stale-content recovery at every one of those doors, which is exactly why the wording was a
named constant to begin with.
*/
export function staleContentApprovalBlockerFor(
  workflowStepId: string | undefined,
  code: MergeLaneDeclineCode,
): string {
  return namedMergeRefusal(workflowStepId, code, STALE_CONTENT_APPROVAL_BLOCKER);
}

/** One shape for every named lane refusal: which gate, which class, what to do, and the classifiable tail. */
function namedMergeRefusal(
  workflowStepId: string | undefined,
  code: MergeLaneDeclineCode,
  canonicalTail: string,
): string {
  const gate = workflowStepId ? `Gate '${workflowStepId}'` : "The merge lane";
  return `${gate} is refused (${code}) - ${mergeLaneDeclineRemedy(code)}: ${canonicalTail}`;
}

/*
FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217):
The two sentences that report "a required pre-merge gate is refused because of its row state" are
KEYED TEXT, not freeform prose: the self-healing stall-disposal progress reset and the failed-step
revival admission compare the generic variant verbatim, and RUFU-217's stall router parses the
gate-named variant to identify which gate to re-seed. Building both from this single template and
reading them back through the parser/predicate keeps a future editorial change from silently
un-keying a dependent consumer; the exact wording is byte-stable and pinned by tests.
The generic variant is what a caller that omits `requiredPreMergeStepIds` (recovery semantics) sees
for any failed/not-approved pre-merge row; the gate-named variant names the first non-approved
required gate whenever gate ids are resolved — both mean the same family of fact, so
`isPreMergeGateFailedBlocker` accepts either. Neither sentence claims a verdict exists or was changed.
*/
export const PRE_MERGE_STEPS_FAILED_BLOCKER = "task has failed pre-merge workflow steps";
const NO_CURRENT_APPROVAL_BLOCKER_PREFIX =
  "task has enabled pre-merge workflow steps without a current approval (gate '";
const NO_CURRENT_APPROVAL_BLOCKER_SUFFIX = "')";

/** Builds the gate-named refusal. Byte-identical to the historical inline template. */
export function buildPreMergeGateApprovalBlocker(gateId: string): string {
  return `${NO_CURRENT_APPROVAL_BLOCKER_PREFIX}${gateId}${NO_CURRENT_APPROVAL_BLOCKER_SUFFIX}`;
}

/** Recovers the named gate id from a gate-named refusal, or undefined for any other blocker. Nullish is "no blocker". */
export function parsePreMergeGateApprovalBlocker(blocker: string | undefined | null): string | undefined {
  if (blocker == null) return undefined;
  if (!blocker.startsWith(NO_CURRENT_APPROVAL_BLOCKER_PREFIX) || !blocker.endsWith(NO_CURRENT_APPROVAL_BLOCKER_SUFFIX)) {
    return undefined;
  }
  const gateId = blocker.slice(
    NO_CURRENT_APPROVAL_BLOCKER_PREFIX.length,
    blocker.length - NO_CURRENT_APPROVAL_BLOCKER_SUFFIX.length,
  );
  return gateId.length > 0 && !gateId.includes("'") ? gateId : undefined;
}

/*
FNXC:VerdictlessFailedGate 2026-09-14-14:47 (RUFU-217, Step 5):
A terminal park re-persists the gate-named refusal INSIDE a bigger sentence: the stall-deadlock
error embeds the unwrapped merge-blocker reason ("In-review stall deadlock: … AUTO_MERGE_RETRY_REJECTED:
Cannot merge X: <blocker>"), so parked-card recovery must recover the named gate id from that
container without loosening the exact-form parser above — every un-parked caller keeps its
byte-exact contract. Scans the LAST occurrence (a container quotes the refusal once, at the end)
and delegates the tail to the exact parser, so a container that merely starts or ends with a
blocker-shaped fragment still has to satisfy the full exact form to resolve.
*/
/** Recovers the gate id from a container sentence embedding the gate-named refusal, or undefined. */
export function parseEmbeddedPreMergeGateApprovalBlocker(text: string | undefined | null): string | undefined {
  if (text == null || text.length === 0) return undefined;
  const index = text.lastIndexOf(NO_CURRENT_APPROVAL_BLOCKER_PREFIX);
  if (index === -1) return undefined;
  return parsePreMergeGateApprovalBlocker(text.slice(index));
}

/**
 * Whether a merge blocker reports the failed / not-approved pre-merge gate row family (generic
 * recovery-semantics sentence or gate-named approval sentence). Content-evidence refusals
 * (stale / unprovable) are deliberately NOT part of this family; the stale-content lane owns them.
 * Nullish input is "no blocker", not this family — callers threading `getTaskMergeBlocker`'s
 * optional return (e.g. the revival sweep filter) may pass it directly.
 */
export function isPreMergeGateFailedBlocker(blocker: string | undefined | null): boolean {
  if (blocker == null) return false;
  return blocker === PRE_MERGE_STEPS_FAILED_BLOCKER
    || parsePreMergeGateApprovalBlocker(blocker) !== undefined;
}

/*
FNXC:OrphanGateRowScope 2026-11-27-16:55 (RUFU-1071):
A step-result row is evidence only for a gate the card still requires. Measured on RUFU-1050: a card
whose Plan Review gate was removed from it at 2026-11-17T00:53Z kept its `plan-review / status=failed /
verdict=REVISE` row from 2026-11-16T17:19Z, Code Review APPROVEd at 03:45:46Z on commit bcf5352a52, and
the merge stayed refused for 6.5 hours with `AUTO_MERGE_RETRY_REJECTED: Cannot merge RUFU-1050: task has
failed pre-merge workflow steps`. `selectTaskWorkflowImpl` (`task-store/workflow-ops.ts`) rewrites
`enabledWorkflowSteps` to the newly selected workflow's default-ON group ids and deletes the prior
selection's materialized step definitions, but never touches `tasks.workflow_step_results`, so the row of
a gate the card no longer runs outlives the gate — and no owner existed: FN-295 owns remediation-archived
rows, FN-279 owns unproven approvals, RUFU-217 owns verdict-less rows, and none asks whether the gate is
still required on the card.

So the predicate takes the required-gate identity. Two rules keep that safe:

1. ONLY a NON-EMPTY set narrows the scan. `undefined` AND an empty set both keep the historical
   results-only answer, because an empty set is not a "no gates" signal anywhere in this design: it is
   also what `resolvePreMergeGateForTask` returns for `resolution === "not-workflow-aware"`, what
   `resolveRequiredPreMergeStepIds` returns for an active fast-lane route, and what a workflow whose
   review gate is a plain prompt node rather than an `optional-group` resolves to (see the
   `ReviewerWakeCandidacy` note in `engine/src/agents/wake-bind.ts`). Recovery and discovery callers —
   the failed-step revival scan, FN-9243's reseed search, the verdict-less admission at
   `self-healing.ts` — pass no set and keep discovering every row exactly as before. The same
   `!set?.size || set.has(...)` guard is already the house style in `describeEngineStallParkBlocker`.

2. A `supersededAt` row is not evidence. Every other consumer of the row shape already disowns it
   (`task-follow-up.ts`, `review-verdict-state.ts`, `approval-destroying-retry.ts`, `no-op-completion-marker.ts`,
   `planner/plan-approval.ts`, and `evaluateGateRelease`'s `row-superseded` refusal), so a row the
   orphan-row owner retires with this stamp must stop refusing a results-only door too — otherwise the
   retirement would be a stamp and not a repair. The safety half is structural, not a special case: for a
   gate the card DOES require, `evaluatePreMergeAdmissionDecision` runs before both row scans, evaluates
   that gate's latest row, never treats `failed` as an approving state, and a `supersededAt` row cannot
   approve — so the card gets the gate-named blocker and never a green light.
*/
export function hasFailedPreMergeWorkflowStepRow(
  task: Pick<Task, "workflowStepResults">,
  requiredPreMergeStepIds?: ReadonlySet<string>,
): boolean {
  return task.workflowStepResults?.some((result) => {
    const phase = result.phase || "pre-merge";
    if (phase !== "pre-merge") return false;
    if (result.supersededAt) return false;
    if (requiredPreMergeStepIds?.size && !requiredPreMergeStepIds.has(result.workflowStepId)) return false;
    return result.status === "failed";
  }) ?? false;
}

/*
FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217, AC2/AC3):
Shared class condition for the three verdict-less re-run admission gates (self-healing re-route,
merge-queue deferral, graph-failure sink). The gate-named refusal is ambiguous on its own — an
authored REVISE, a live `pending` row, and a plumbing verdict-less failure all render it — so the
condition re-resolves the named gate's approval through the SAME evaluator that produced the
blocker (same gate ids, same merge content) and accepts only `verdictLessFailed`. The stale-content
and unprovable sentences fail the parse and can never reach the reseed lane through this door;
the stale lane keeps exclusive ownership of its refusals.
*/
/** Whether `blocker` names a gate whose latest required row is verdict-less failed. */
export function namesVerdictLessFailedGate(
  task: Pick<Task, "workflowStepResults" | "repositoryScope">,
  blocker: string | undefined | null,
  options: { requiredPreMergeStepIds?: ReadonlySet<string>; mergeContent?: MergeContentDescriptor } = {},
): boolean {
  const gateId = blocker == null ? undefined : parsePreMergeGateApprovalBlocker(blocker);
  if (!gateId) return false;
  /*
  FNXC:OwedVerdictSkipSeedable 2026-12-02-08:52 (RUFU-1212):
  This predicate is the CALLER-side dictionary of the seed lane: the merge queue (project-engine) and the
  self-healing candidate filter both ask it before they ever reach `rerouteUnrunPreMergeGateToReview`. A
  seedable class that is admitted inside the lane but not here is inert — the caller never calls — which is
  precisely the two-dictionaries defect RUFU-641's own card is about. So the owed-verdict `skipped` row
  joins the family here, and both consumers widen together. The NAME stays (`verdict-less` describes the
  shared fact: the named gate refused while owing an authored verdict), exactly as `push:origin` keeps its
  name after the target stopped defaulting to origin.
  */
  return evaluatePreMergeApprovals(task, options).some(
    (approval) => approval.workflowStepId === gateId
      && (approval.verdictLessFailed === true || approval.owedVerdictSkip === true),
  );
}

/**
 * Thrown by merge doors when the ONLY thing standing between a card and merge is an
 * enabled pre-merge gate that has not run yet. Callers must treat it as "retry after the
 * gate reports", never as a terminal failure: no `status:"failed"` park, no retry-budget
 * burn, no operator handoff.
 */
export class PreMergeStepsNotRunError extends Error {
  readonly code = "pre-merge-steps-not-run" as const;
  readonly taskId: string;
  constructor(taskId: string, message = `Cannot merge ${taskId}: ${PRE_MERGE_STEPS_NOT_RUN_BLOCKER}`) {
    super(message);
    this.name = "PreMergeStepsNotRunError";
    this.taskId = taskId;
  }
}

/** True when a `getTaskMergeBlocker` reason is the deferrable unrun-gate reason. */
export function isPreMergeStepsNotRunBlocker(blocker: string | undefined): boolean {
  return blocker === PRE_MERGE_STEPS_NOT_RUN_BLOCKER;
}

/*
FNXC:PreMergeApproval 2026-09-22-21:42 (RUFU-276):
The deferral contract only reaches the lanes that receive the ALREADY-canonical sentence. Three
producers instead publish a refusal carrying that sentence inside a larger string:
 - `PreMergeStepsNotRunError` (this file) → `Cannot merge <id>: <sentence>`;
 - the bounded-merge-retry seam → `AUTO_MERGE_RETRY_REJECTED: <that error message>`;
 - `getTaskMergeBlocker`'s blocking-status arm → `task is marked 'failed': <that park>`.
Verbatim comparison fails on all three, so RUFU-225's park named the deferral in prose while every
classifier downstream read it as a generic terminal failure. This predicate is the single
wrap-aware answer to "does this refusal report a required pre-merge gate that has not run?", and
it is deliberately substring-based: the sentence is a constant, never user- or diff-derived text.

It must NOT replace `isPreMergeStepsNotRunBlocker` at the four merge doors: those are fed the
bare sentence by `getTaskMergeBlocker`'s approval arm and the wrapped form would make a genuinely
terminal failed card look deferrable. Consumers here are the deferral/recovery lanes that read an
already-composed refusal: the retry seam, the self-healing repair arm, and the stall projection.
*/

/** True when a composed refusal (typed-error message, retry park, or failed-status blocker) embeds the unrun-gate sentence. */
export function isPreMergeStepsNotRunRefusal(refusal: string | null | undefined): boolean {
  return typeof refusal === "string" && refusal.includes(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
}

// FNXC:StaleContentBlockerLeaf 2026-12-13-14:01 (RUFU-1066): isStaleContentApprovalBlocker moved to
// merge/stale-content-blocker.ts and is re-exported near the top of this file.

export const TASK_DONE_BYPASS_BLOCKER_MESSAGE =
  "done bypass requires merge confirmation or explicit no-commits policy";

/**
 * Returns a human-readable reason when a task in review is not safe to finalize.
 * Undefined means the task is eligible to move from `in-review` to `done`.
 */
/**
 * The pause reason the review-stall classifier writes. Repeated as a literal rather than imported from
 * `../tasks/manual-retry-reset.js`, which pulls `../store.js` and the core index barrel as VALUE imports:
 * `store.ts` already reaches this module through the merge-blocker chain, so importing a constant here
 * would close a runtime cycle that typecheck cannot see. Drift is pinned by pause-blocker-attribution.test.ts
 * against the real constant, so the two spellings cannot disagree silently.
 */
const IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON = "in-review-stall-deadlock";

/**
 * Names the pre-merge gate behind an engine-authored review-stall park, or `null` when nothing
 * gate-shaped explains it.
 *
 * FNXC:PauseBlockerAttribution 2026-10-02-18:05 (RUFU-504): deliberately returns `null` rather than a
 * guess. A park with no failed/pending pre-merge row keeps the plain `task is paused` sentence, because
 * inventing a cause would be worse than a tautology — it would send the operator to a gate that is fine.
 * Read-only over the row shape: it decides nothing and waives nothing.
 */
export function describeEngineStallParkBlocker(
  task: Pick<Task, "workflowStepResults"> & Partial<Pick<Task, "pausedReason">>,
  requiredPreMergeStepIds?: ReadonlySet<string>,
): string | null {
  if (task.pausedReason !== IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON) return null;
  const rows: WorkflowStepResult[] = task.workflowStepResults ?? [];
  const preMerge = rows.filter((row) => row.phase === "pre-merge");
  // Per step, the LATEST row is the one that counts: a `failed` row superseded by a later passed row is
  // not the blocker, and naming it would blame a gate that has since approved.
  const latestByStep = new Map<string, WorkflowStepResult>();
  for (const row of preMerge) latestByStep.set(row.workflowStepId, row);
  const scoped = [...latestByStep.values()].filter(
    (row) => !requiredPreMergeStepIds?.size || requiredPreMergeStepIds.has(row.workflowStepId),
  );
  const offender = scoped.filter((row) => row.status === "failed" || row.status === "pending").pop();
  if (offender) {
    const verdict = offender.verdict ? `verdict ${offender.verdict}` : "no authored verdict";
    return `required pre-merge step '${offender.workflowStepId}' is '${offender.status}' with ${verdict}`;
  }
  /*
  FNXC:PauseBlockerAttribution 2026-10-02-17:42 (RUFU-505):
  The case my own first cut went silent on. Once a required gate is bypassed (RUFU-504's canary: an
  operator-authorized waiver of a zero-diff `failed` row), the row is `skipped`, so a `failed`/`pending`
  scan finds nothing and the sentence fell back to the plain tautology I was filed to remove — on the exact
  card that had just been waived. A waived gate with no merge owner is its own readable state, so name it.
  Limited to rows carrying `bypassedBy`: an ordinary workflow skip (no-op finalize, disabled step) is not a
  hold worth reporting, and inventing "bypassed" for it would be worse than silence.
  */
  const waived = scoped.filter((row) => row.status === "skipped" && row.bypassedBy).pop();
  if (waived) {
    return `required pre-merge step '${waived.workflowStepId}' was bypassed and no merge owner has run`;
  }
  return null;
}

/*
FNXC:ReviewGatePark 2026-12-10-11:55 (RUFU-1405):
The second registered discharge of the blocking-status arm, and it is narrower than the first
(`isZeroCommitWorkspaceLandPark`): it fires only on `status: "failed"`, and only for a card carrying a
durable outside-workflow closure record whose checkout proof already measured nothing undelivered.

Measured on RUFU-1405 at 2026-12-10T11:0xZ: the card's delivery is on `main` (patch-equivalent branch
tip), the operator ordered it closed three times, and the closure ladder refused at this arm because
the dead review lane (provider 402 RESOURCE_EXHAUSTED — prepaid credits depleted) had crashed the
code-review gate and the graph-failure sink parked the card with exactly this token. RUFU-1144 left
this arm deliberately untouched — "a closed card with undelivered content is still refused" — and that
rule stands for EVERY other failed status; this is the one park the closure's own operator
authorization and checkout proof answer, because the park describes a review lane that could not run,
not content the card owes.

FNXC:ReviewGatePark 2026-12-10-13:04 (RUFU-1405, measured second wave):
The first cut keyed the discharge on the graph-failure sink's error sentence
(`REVIEW_GATE_REMEDIATION_UNSCHEDULED:` prefix). Measured twelve minutes after that fix deployed: the
new engine's stall sweep re-parked this very card (paused, `in-review-stall-deadlock`) and OVERWROTE
`error` with the stall sentence — the prefix matcher died on the exact card it was authored for, and
the verb whose whole purpose is retiring delivered cards was defeated by an engine re-park of a card
the ladder had already adjudicated. The durable authority is the closure RECORD, not the error
sentence: a record is only ever visible to this arm during a crossing the ladder admitted after its
proof gate (step 5) measured nothing undelivered, so record + `status: "failed"` IS the adjudicated
shape — undelivered cards die at step 5 and never reach a crossing carrying a record. The error
sentence is no longer consulted; the producer's token module stays the park's own vocabulary.
*/
function isClosureDischargedReviewGatePark(task: Pick<Task, "status" | "error" | "sourceMetadata">): boolean {
  if (readOutsideWorkflowClosure(task) === null) return false;
  return task.status === "failed";
}

export function getTaskMergeBlocker(
  /*
  FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
  `sourceMetadata` joins the pick because the ONE registered discharge of the missing-gate arm reads
  the closure record from it through the same validated reader every other classifier uses. Reading
  `task.sourceMetadata` directly would let a malformed record discharge a merge gate; `readOutsideWorkflowClosure`
  returns null for anything it cannot validate, so an unreadable record keeps today's refusal.
  */
  task: Pick<Task, "column" | "paused" | "status" | "error" | "steps" | "workflowStepResults" | "repositoryScope" | "mergeDetails"> & Partial<Pick<Task, "humanMergeApproval" | "noCommitsExpected" | "targetRepository">> & Partial<Pick<Task, "pausedReason">> & Partial<Pick<Task, "sourceMetadata">> & Partial<Pick<Task, "stepSyncFailure">>,
  options: {
    manual?: boolean;
    skipColumnIdentityCheck?: boolean;
    reviewColumns?: ReadonlySet<string>;
    /*
    FNXC:HumanMergeApproval 2026-09-17-18:09:
    FN-514 — exclude ONLY this feature's own barrier. Two callers legitimately need that:
      • `resolveHumanMergeDecisionPoint`, which is computing whether a decision is DUE and must not
        report "you cannot decide because you have not decided";
      • already-landed recovery (`getTaskHardMergeBlocker` / `getMergeConfirmedFinalizationBlocker`),
        because a branch already on the target cannot be un-landed by a lock appearing in history, and
        parking proven delivery `failed` would be a strictly worse outcome than finalizing it.
    Every ordinary delivery door leaves it ON.
    */
    skipHumanMergeApproval?: boolean;
    /** Live delivery evidence, when the caller is an owner about to deliver. */
    humanMergeEvidence?: HumanMergeApprovalEvidence;
    /*
    FNXC:RequiredPreMergeSteps 2026-08-22-21:11:
    Merge doors receive the workflow-resolved enabled pre-merge groups so an
    unrun gate cannot be mistaken for approval. Recovery scanners deliberately
    omit this input: they must still discover resultless cards and route them
    back to their graph gate rather than hiding a recoverable wedge.

    FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217, AC4) refined that boundary: the
    DISCOVERY side (failed-step revival's row scan, FN-9243's reseed search) keeps the result-only
    view — forwarding would answer "gate missing" and hide exactly the resultless card it hunts.
    The DISPOSAL side (the in-review stall classifier and every store hydration site that answers
    `inReviewStall`) now FORWARDS: RUFU-204's deadlock parked on a refusal sentence the door would
    never have written, so a card already proven blocked must be reasoned about with the door's own
    answer. Not-run deferrals surfacing there are suppressed in `getInReviewStallReason` itself.

    FNXC:OrphanGateRowScope 2026-11-27-16:55 (RUFU-1071): this input now scopes the door's two ROW scans
    (the `pending` scan and the `hasFailedPreMergeWorkflowStepRow` arm) as well as the approval arm, so a
    row for a step the card no longer runs cannot refuse a merge. The contract on its shape is exact:
    ONLY a NON-EMPTY set narrows anything. `undefined` and an EMPTY set both keep results-only discovery,
    because an empty set is NOT a "no gates" answer — it is also what `resolvePreMergeGateForTask` yields
    for `resolution === "not-workflow-aware"` (a store with no selection readers), what
    `resolveRequiredPreMergeStepIds` yields for an active fast-lane route, and what a workflow whose review
    gate is authored as a plain prompt node instead of an `optional-group` resolves to. Reading an empty
    set as "this card requires no gate" would silently release a merge whose only gate is a prompt node.
    `deriveRequiredPreMergeStepIds` is the door-side helper that turns "no identity" back into `undefined`
    instead of an empty set; callers holding a `ResolvedPreMergeGate` should use it.
    */
    requiredPreMergeStepIds?: ReadonlySet<string>;
    mergeContent?: MergeContentDescriptor;
    staleReviewCallbackWaiver?: NonNullable<Parameters<typeof evaluatePreMergeApprovals>[1]>["staleReviewCallbackWaiver"];
  } = {},
): string | undefined {
  /*
  FNXC:WorkflowTransitionPolicy 2026-07-19-13:30 (PR #2341 review):
  `skipColumnIdentityCheck` exists for callers that have ALREADY proven review-lane
  identity by a stronger means than the literal column id — the KTD-5 transition
  validator resolves the source column's `merge-blocker` trait flag from the workflow
  IR, so a custom workflow's review lane can carry any column id. Those callers used
  to spoof `{ ...task, column: "in-review" }`, which would silently misapply any
  future column-dependent logic added here; the explicit option keeps the content
  checks (paused / blocking status / incomplete steps / pre-merge step results) as
  the sole deciders without lying about the task's actual column.
  */
  /*
  FNXC:WorkflowLifecycleColumns 2026-07-31-00:20 (batch-core feed):
  `reviewColumns` is an optional RESOLVED answer; omitted, this is exactly today's behaviour.

  Distinct from `skipColumnIdentityCheck`, which says "I have already proven lane identity, do not
  check at all". This says "check, against THESE columns" — the caller that knows the board but still
  wants the identity check enforced. Collapsing the two would let a caller silently skip the check
  when all it wanted was to name the lane.

  The live defect this fixes is in `moves.ts`: the review → complete transition guard resolves BOTH
  columns from the workflow, then called this helper, which re-asked with the literal and refused —
  so on a renamed board that move threw `Cannot move FN-1 to done: task is in 'signoff', must be in
  'in-review'` even though the transition had just been validated as legal. A half-conversion, where
  the outer question is resolved and the inner one is not.

  DELIBERATE-LITERAL — the unconverted-caller default, reviewed 2026-07-31-00:20. The message names
  the resolved lanes when they are known, so it can never point at a column the board does not have.
  */
  if (!options.skipColumnIdentityCheck) {
    /*
    FNXC:MergeReadiness 2026-08-23-18:49:
    An empty resolved lane set means the workflow supplied no usable trait answer. Preserve the
    documented legacy identity fallback until at least one resolved review lane is available; treating
    an empty Set as authoritative would make every column fail while the error still names `in-review`.
    */
    const reviewColumns = options.reviewColumns?.size ? options.reviewColumns : undefined;
    const inReviewLane = reviewColumns
      ? reviewColumns.has(task.column)
      : task.column === "in-review";
    if (!inReviewLane) {
      const expected = reviewColumns
        ? [...reviewColumns].map((c) => `'${c}'`).join(" or ")
        : "'in-review'";
      return `task is in '${task.column}', must be in ${expected}`;
    }
  }

  /*
  FNXC:ZeroCommitLandingProof 2026-09-25-12:05 / 2026-09-27-01:01 (RUFU-274 Step 6):
  A card refused because its branch carried zero commits while its checkout still held the work stays
  refused from the row alone, so the hold outlives the process that wrote it and the board chip states it
  without a re-probe. RUFU-262 is the loss: 0 ahead of `main`, worktree still dirty, card `done`.

  It is placed ABOVE the generic pause arm because the shipped hold pairs its marker with the observable
  pause pair (`paused` + `pausedReason: "manual-hold"`) so the card is visible in the lane it sits in; a
  refusal that answered `"task is paused"` would hide the one thing an operator must act on — that files
  survive in a worktree and a merge would drop them. It sits above the pre-merge and human-merge-approval
  gates because it is about content automatic delivery cannot safely touch, not lane bookkeeping, and it is
  NOT waived by `manual`: `manual` lets a human see past scheduler-transient states, not license discarding
  content — the merge would drop the uncommitted files whoever asks for it. The remedy is on the worktree
  (commit or discard); the refusing lane clears the hold on its next pass once the evidence changes.
  */
  const uncommittedWorkHold = getUncommittedWorkHoldBlocker(task);
  if (uncommittedWorkHold) return uncommittedWorkHold;

  /*
  FNXC:CrossRepoLanding 2026-09-05-00:00 (STAS-286):
  A card that declares `targetRepository` had its lane provisioned in ANOTHER
  repository, so the commits on its branch carry that repository's history, not
  this project's trunk's. Landing such a branch into the project trunk is not a
  merge the engine can reason about — the file sets do not share a common base —
  and silently attempting it is how foreign history would end up on main.
  Landing therefore needs an explicit operator ruling on the specific card.
  This is a content gate, not lane bookkeeping, so it sits with the other
  content holds, is not waived by `manual`, and (via `getTaskHardMergeBlocker`
  delegating here) also holds the recovery scanners. The merger's own
  provisioning call resolves the same repository, so a declared card can only
  ever have a foreign lane to land.

  FNXC:CrossRepoLanding 2026-12-13-09:05 (RUFU-847): this guard reads the RAW
  declaration and deliberately has no project-root context. A declaration equal
  to the project root is provisioning a no-op, but this door still refuses it —
  fail-closed, cleared by the operator (PATCH null or an explicit ruling). The
  equality is pinned as intentional in merger-cross-repo-landing-guard.test.ts;
  do not "align" it by threading a root comparison into the merge blocker.
  */
  if (typeof task.targetRepository === "string" && task.targetRepository.trim()) {
    return `task declares targetRepository '${task.targetRepository.trim()}' — its lane lives in that repository, not this project's checkout, so automatic delivery cannot land it here; landing cross-repo work needs an explicit operator ruling`;
  }

  if (task.paused) {
    /*
    FNXC:PauseBlockerAttribution 2026-10-02-18:05 (RUFU-504):
    `task is paused` is a TAUTOLOGY when the pause is the engine's own review-stall park: the park is the
    symptom of the refusal, so the sentence names the symptom and never the gate that caused it. Measured
    2026-10-02 on saneca: 15 review-lane cards each answered `stallReason {code:"merge-blocker", reason:
    "task is paused"}` while the actual blocker was a `code-review` row left `failed` with NO authored
    verdict by a per-repo review that had declared itself "not a blocking reviewer verdict". The operator
    could not tell a stalled review from a hand-held card, and neither could any lane that reads this
    authority. Precedent for looking past a park the engine wrote itself: `isZeroCommitWorkspaceLandPark`
    below, and the RUFU-274 note above this arm, which already refuses to let `"task is paused"` hide the
    one thing an operator must act on.

    This ENRICHES the sentence and waives nothing: the arm still returns a blocker string, so the merge
    door, the stall classifier, the wedge notification and `getTaskHardMergeBlocker` (which passes
    `paused: false` anyway) keep refusing exactly as before — only the cause becomes readable. Keyed on the
    engine-authored park reason on purpose: a hand pause answers verbatim as it always has, which is also
    what the existing `"task is paused"` assertions in task-merge.test.ts and task-stall-reason.test.ts
    continue to get.
    */
    const parkedGate = describeEngineStallParkBlocker(task, options.requiredPreMergeStepIds);
    if (parkedGate) return `task is paused (${IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON}): ${parkedGate}`;
    return "task is paused";
  }

  const blockingStatuses = options.manual === true ? HARD_BLOCKING_TASK_STATUSES : BLOCKING_TASK_STATUSES;
  /*
  FNXC:ReviewGatePark 2026-12-10-11:55 (RUFU-1405): the closure record discharges the graph-failure
  sink's own `REVIEW_GATE_REMEDIATION_UNSCHEDULED:` park and NOTHING ELSE — see the predicate above
  for the three conjuncts (record, `failed`, producer's literal) and for why every other blocking
  status keeps refusing a closed card.
  */
  if (task.status && blockingStatuses.has(task.status) && !isZeroCommitWorkspaceLandPark(task) && !isClosureDischargedReviewGatePark(task)) {
    return task.error
      ? `task is marked '${task.status}': ${task.error}`
      : `task is marked '${task.status}'`;
  }
  /*
  FNXC:ZeroCommitWorkspaceDelivery 2026-09-30-20:43 (RUFU-451):
  The one blocking status this door looks past: a `failed` whose entire evidence is the workspace
  partial-land park that the board's own sweep wrote for a card authorized to deliver zero commits.
  The sweep judged a git-invisible delivery as lost work, but for that contract "no branch, no landedSha"
  is the expected shape, so the park was a false terminal — and because every door and the stall
  classifier consults this authority, that single write refused the merge, the operator's manual drag,
  and every recovery lane at once. Measured on SANE-509: `409 code=merge-blocked` on a card whose
  delivery was real, review-approved, and declared source-free in its own plan.

  The waiver is exactly three facts wide (`isZeroCommitWorkspaceLandPark`): the card's own explicit
  `noCommitsExpected`, `status: "failed"`, and an `error` naming one of the two sentences only that
  sweep writes. Anything else — a later unrelated failure, a pause, a negative or unrun gate, a held
  human merge approval — still refuses through the arms above and below, so nothing here approves content.
  `noCommitsExpected` is read as an optional pick, so a caller that withholds it keeps today's refusal.
  */

  /*
  FNXC:ClosureIncompleteSteps 2026-12-10-11:55 (RUFU-1405):
  The closure record discharges this arm too. The record is only ever written AFTER the checkout proof
  passed (nothing undelivered in the card's own checkouts) under a durable operator authorization, so
  a `pending`/`in-progress` step on a closed card is a dead-lane artifact — the step never ran because
  the lane that ran it is gone — not work the card owes. RUFU-1405's step 1 sat `pending` behind a
  review lane dead since 4.12 (provider 402), and the closure ladder refused the operator's order on
  it three times. WITHOUT a record this arm is byte-identical: an open card with incomplete steps still
  refuses, because for an open card the step is a live obligation, not an artifact.
  */
  if (
    task.steps.length > 0
    && task.steps.some((step) => NON_TERMINAL_STEP_STATUSES.has(step.status))
    && readOutsideWorkflowClosure(task) === null
  ) {
    return "task has incomplete steps";
  }

  /*
  FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577):
  THE FAIL-CLOSED PLAN ARM. A card whose store read could not parse its PROMPT.md into steps carries the
  derived `stepSyncFailure` record, and a merge of a card whose plan cannot be read would merge a plan no
  gate, no reviewer and no scheduler has ever seen. The arm keys ONLY on that derived field - never on
  `stallReason`, which task-core.ts forbids as merge authority - and it sits ABOVE the incomplete-steps
  arm and BELOW every arm that names a more specific truth (column identity, content holds, pause,
  blocking status). Production overlap with the incomplete-steps arm is impossible by construction: the
  sync - and so the record - exists only for a card whose persisted `steps` are empty, which is exactly
  the shape the incomplete-steps arm (gated on `task.steps.length > 0`) cannot name. The ordering
  between the two is therefore a pure-function property, proved by the classifier-ordering matrix in
  task-merge-unparsable-plan.test.ts, never through a store read.

  It is deliberately NOT waived anywhere: `getTaskCompletionBlocker`-class waivers (the
  `isPreMergeStepsNotRunRefusal` precedent) do not reach it, because a card whose plan cannot be read has
  not proven its steps done, and the RUFU-449 plan-gate shape (`awaiting-approval` is a blocking status)
  keeps answering through the blocking-status arm above, unchanged.
  */
  if (task.stepSyncFailure) return UNPARSABLE_STEP_PLAN_BLOCKER;

  /*
  FNXC:PreMergeApproval 2026-08-23-06:52:
  FN-180 requires a positive approval for each enabled gate. Missing and rejected
  results exit through a fresh gate run (or the audited FN-7720 bypass); stale and
  unprovable diff evidence exit through a review over current content.
  */
  /*
  FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
  THE CONFINED DISCHARGE. A card closed as delivered outside the workflow carries a record whose
  proof measured its own checkout — clean, or already contained in the integration branch — so the
  merge door has nothing left to deliver and an unrun gate is unrunnable here, not unmet work. The
  scan skips a discharged gate but keeps hunting, so a gate that speaks further down the list still
  refuses on the same card. A gate that DID speak keeps its opinion; only SILENCE is discharged, which
  is the rule `complete-column-gate-evidence.ts` encodes for the move door.

  FNXC:ReviewGatePark 2026-12-10-11:55 (RUFU-1405) widened the discharged silence from one shape to
  two: `missing` (RUFU-1144, unchanged) plus the ownerless verdict-less `skipped` row below. Every
  other arm of this function (uncommitted-work hold, pause, human merge approval, failed rows) is
  untouched, and the blocking-status and incomplete-steps arms discharge ONLY the two shapes named at
  their own sites — so a closed card with undelivered content, an authored verdict, or any other
  blocking status is still refused.
  */
  const closureDischargesMissingGate = readOutsideWorkflowClosure(task) !== null;
  const approval = evaluatePreMergeAdmissionDecision(task, options).gates.find((candidate) => {
    if (candidate.state === "approved") return false;
    if (!closureDischargesMissingGate) return true;
    if (candidate.state === "missing") return false;
    /*
    FNXC:ReviewGatePark 2026-12-10-11:55 (RUFU-1405):
    The second discharged silence: an ownerless verdict-less `skipped` row (RUFU-657's shape — terminal
    `skipped`, no authored verdict, no `bypassedBy`, no honest `notRunReason`, no archive stamp) that
    RUFU-1212 already routes as `owedVerdictSkip`. Measured on RUFU-1405: the crashed reviewer
    (provider 402 RESOURCE_EXHAUSTED) left the latest `code-review` row exactly in that shape, the
    merge door named it `not-approved`, and no lane could re-run the gate on a card whose review lane
    is dead. The gate is SILENT, not dissenting — the same fact RUFU-1144's `missing` discharge rests
    on — so the closure record discharges it here and nowhere else: an authored REVISE, a workspace
    revision churn, an archived carrier, or any other `not-approved` shape keeps refusing this card
    (the scan keeps hunting, exactly as RUFU-1144's rule states). This discharge deliberately does
    NOT touch RUFU-657's reseed lane: it never re-runs the gate, it only stops an ownerless row from
    refusing a card the operator ordered closed with a proven-empty checkout.
    */
    if (candidate.state === "not-approved" && candidate.owedVerdictSkip === true) return false;
    return true;
  });
  if (approval?.state === "missing") return PRE_MERGE_STEPS_NOT_RUN_BLOCKER;
  /*
  FNXC:PreMergeApproval 2026-09-05-23:08:
  FN-295: name the gate. The bare sentence sent an operator hunting through three review lanes for the
  one row without an approval, and the wrong guess cost three full review re-runs. The gate id is the
  single fact needed to act; every other approval blocker already implies its own remedy.
  */
  if (approval?.state === "not-approved") {
    return buildPreMergeGateApprovalBlocker(approval.workflowStepId);
  }
  if (approval?.state === "stale-content") {
    return staleContentApprovalBlockerFor(approval.workflowStepId, "stale-content");
  }
  if (approval?.state === "unprovable-content") {
    return namedMergeRefusal(
      approval.workflowStepId,
      "unprovable-content",
      "task has no provable approval for the content being merged",
    );
  }

  /*
  FNXC:HumanMergeApproval 2026-09-17-18:09:
  FN-514's per-card delivery lock, evaluated AFTER every automatic gate so the operator is only ever
  asked about work that is genuinely finished. It is a typed human WAIT, never a failure: callers
  classify it with `isHumanMergeApprovalBlocker` and must not park the card, burn a retry budget or
  trigger an automatic replan. Recovery scanners that pass no evidence still see the lock rather than
  mistaking a locked card for merge-ready.
  */
  if (options.skipHumanMergeApproval !== true) {
    const humanBlocker = getHumanMergeApprovalBlocker(task, {
      ...(options.humanMergeEvidence ?? {}),
      ...(options.mergeContent !== undefined && options.humanMergeEvidence?.mergeContent === undefined
        ? { mergeContent: options.mergeContent }
        : {}),
    });
    if (humanBlocker) return humanBlocker;
  }

  // Only pre-merge workflow step failures block merge.
  // Post-merge failures run after merge and do not block it.
  //
  /*
  FNXC:OrphanGateRowScope 2026-11-27-16:55 (RUFU-1071):
  Scoped to the required gate identity for the same reason as the failed arm below: a `pending` row left
  behind by a gate the card no longer runs is not an incomplete step on this card. The identity rule is the
  identical one — `undefined` or an EMPTY set keeps results-only discovery (see
  `hasFailedPreMergeWorkflowStepRow` for why an empty set is never "no gates"), so a legacy embedder, a test
  double, and every recovery scanner keep today's answer byte-for-byte.
  */
  if (
    task.workflowStepResults?.some((result) => {
      const phase = result.phase || "pre-merge";
      if (phase !== "pre-merge" || !NON_TERMINAL_WORKFLOW_STATUSES.has(result.status)) return false;
      return !options.requiredPreMergeStepIds?.size
        || options.requiredPreMergeStepIds.has(result.workflowStepId);
    })
  ) {
    return "task has incomplete or failed pre-merge workflow steps";
  }

  /*
   * FNXC:ReviewLaneBypass 2026-07-09-00:00:
   * `bypassFailedPreMergeReviewStep` (store.ts) recovers a card stranded here by
   * rewriting the selected step's `status` from `"failed"` to `"skipped"` (see
   * `getLatestFailedPreMergeReviewStep` below) plus bypass audit metadata. A
   * bypassed step therefore no longer matches this branch, so this function
   * stays byte-identical in logic — the bypass works upstream of the blocker,
   * not by special-casing it here (FN-7720).
   *
   * FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217):
   * The scan moved into `hasFailedPreMergeWorkflowStepRow` unchanged; the recovery admissions that
   * pair a gate-named refusal with a failed-row conjunct now read the same predicate, so the door
   * and the sweeps can never disagree on what "has a failed pre-merge row" means.
   *
   * FNXC:OrphanGateRowScope 2026-11-27-16:55 (RUFU-1071):
   * The scan now receives the gate identity, so a `failed` row whose step is outside the set the card
   * requires no longer refuses. This is the door half of the RUFU-1050 fix; the row itself is retired in
   * place by `reconcileOrphanedPreMergeGateRows` so results-only callers stop refusing it too.
   */
  if (hasFailedPreMergeWorkflowStepRow(task, options.requiredPreMergeStepIds)) {
    return PRE_MERGE_STEPS_FAILED_BLOCKER;
  }

  return undefined;
}

/*
FNXC:ReviewLaneBypass 2026-09-06-00:47:
An archived remediation carrier preserves a failed review for history but used to erase the only
status the audited operator bypass could select. Select that carrier without changing archive writers;
a live failure remains preferred and automatic remediation continues to select only live failures.

FNXC:OrphanGateRowScope 2026-12-08-05:50 (RUFU-1198):
THE FAILED ARM NOW ANSWERS THE SAME IDENTITY QUESTION THE MERGE DOOR ALREADY ASKS. The bypass affordance
used to select ANY pre-merge `status === "failed"` row, so a dead record — a row whose gate the card no
longer runs, or one `reconcileOrphanedPreMergeGateRows` has retired with `supersededAt` — could be
offered as "the" bypass target, and a dead row newer than a live refusal could mask the gate the
operator actually needs to act on. The optional `requiredPreMergeStepIds` applies the rule shipped by
RUFU-1071 in `hasFailedPreMergeWorkflowStepRow` VERBATIM: only a NON-EMPTY set narrows; `undefined` and
an empty set keep the historical results-only answer byte-for-byte, because an empty set is also the
`not-workflow-aware` / active-fast-lane / plain-prompt-node answer and is never a "no gates" signal.
A `supersededAt` row is not a bypass target: every other consumer of the row shape already disowns it
(see the RUFU-1071 comment above), and offering a retired row would be a dead affordance the store's
own scan would then refuse. The archived-carrier arm, the recency sort, and the one-argument behavior
are unchanged.
*/
export function getLatestFailedPreMergeReviewStep(
  task: Pick<Task, "workflowStepResults">,
  requiredPreMergeStepIds?: ReadonlySet<string>,
): WorkflowStepResult | undefined {
  const results = task.workflowStepResults ?? [];
  const recentFirst = (a: WorkflowStepResult, b: WorkflowStepResult) => {
    const aTs = Date.parse(a.completedAt || a.startedAt || "");
    const bTs = Date.parse(b.completedAt || b.startedAt || "");
    return (Number.isFinite(bTs) ? bTs : 0) - (Number.isFinite(aTs) ? aTs : 0);
  };
  const isPreMerge = (result: WorkflowStepResult) => (result.phase || "pre-merge") === "pre-merge";
  return results.filter((result) => isPreMerge(result) && result.status === "failed"
    && !result.supersededAt
    && (!requiredPreMergeStepIds?.size || requiredPreMergeStepIds.has(result.workflowStepId))).sort(recentFirst)[0]
    ?? results.filter((result) => isPreMerge(result)
      && isArchivedRemediationCarrier(result)
      && (result.remediationArchivedFromStatus === "failed" || result.remediationArchivedFromStatus === "advisory_failure")
      && !result.bypassedBy
      && !result.supersededAt).sort(recentFirst)[0];
}

/*
FNXC:WorkflowResolvedColumns 2026-07-30-20:50:
`reviewColumns` threads straight through to `getTaskMergeBlocker`, for the same reason that helper takes
it: omitted, the identity check falls back to the literal `in-review` and refuses a card sitting in its
own board's review lane.

This wrapper was the blind spot behind a whole class: its callers are self-healing sweeps whose column
QUERY was also a literal, so the unwired check was unreachable and therefore unnoticed. Widening a
sweep's query ACTIVATES it — the sweep starts finding renamed-board cards and this then declines every
one. Optional, so no caller changes behaviour until it passes the set.
*/
/*
FNXC:WorkflowResolvedColumns 2026-07-30-21:10:
DELIBERATE-LITERAL — the review-eligible SENTINEL, reviewed 2026-07-30-18:20.

NOT a lifecycle column. `getTaskHardMergeBlocker` answers "is this card blocked by anything other than
where it sits?", and its callers are recovery paths for work that has ALREADY LANDED — a merge-confirmed
card whose graph crashed can be resting in any column. They pass this sentinel so the identity check is
satisfied by construction and the real blockers (paused / blocking status / incomplete steps / failed
pre-merge steps) remain the sole deciders.

Named and exported because two recovery paths were spelling it independently, and one of them
(`project-engine.ts`) forgot to and instead passed the card's own column — which on a renamed board
parked already-merged work as `failed` with "Merge confirmed but finalization blocked: task is in
'signoff', must be in 'in-review'". One name, one meaning, one place to find it.
*/
export const REVIEW_ELIGIBLE_SENTINEL_COLUMN = "in-review";

/*
FNXC:WorkflowMerge 2026-07-30-21:25 (#2964 review — coderabbitai, "normalize `queued` before the
sentinel blocker check"): ONE SPELLING OF "TRANSIENT ON ALREADY-LANDED WORK", NOT TWO.

`mergeConfirmed` means the branch HAS landed. The statuses below are in-flight bookkeeping the graph
never got to clear, so on a merge-confirmed card they are soft state to drop — not hard blockers that
park finished work `failed`.

Extracted because the two finalization paths were spelling the set independently and had already
DIVERGED: `auto-merge-finalization.ts` cleared `queued`, `project-engine.ts` cleared only the two
`merging*` values. `queued` is a BLOCKING status (`SCHEDULER_TRANSIENT_STATUSES`), so a merge-confirmed
card the scheduler had queued reached the blocker check with it intact and got parked `failed` — the
same "already-landed work parked failed" bug this change fixes for renamed columns, surviving one layer
down. Same failure shape as the sentinel above, same remedy: one name, one meaning.
*/
export const MERGE_CONFIRMED_TRANSIENT_STATUSES: ReadonlySet<string> = new Set([
  "merging",
  "merging-pr",
  "queued",
]);

/** Status a merge-confirmed card should be judged on: transient in-flight bookkeeping cleared. */
export function clearMergeConfirmedTransientStatus(status: string | undefined): string | undefined {
  return status !== undefined && MERGE_CONFIRMED_TRANSIENT_STATUSES.has(status) ? undefined : status;
}

export function getTaskHardMergeBlocker(
  task: Pick<Task, "column" | "paused" | "status" | "error" | "steps" | "workflowStepResults" | "repositoryScope" | "mergeDetails"> & Partial<Pick<Task, "humanMergeApproval" | "noCommitsExpected" | "targetRepository">> & Partial<Pick<Task, "sourceMetadata">>,
  options: { reviewColumns?: ReadonlySet<string>; requiredPreMergeStepIds?: ReadonlySet<string>; mergeContent?: MergeContentDescriptor; staleReviewCallbackWaiver?: NonNullable<Parameters<typeof evaluatePreMergeApprovals>[1]>["staleReviewCallbackWaiver"] } = {},
): string | undefined {
  return getTaskMergeBlocker({
    ...task,
    steps: task.steps ?? [],
    paused: false,
    status: task.status === "failed" ? undefined : task.status,
    error: undefined,
  }, {
    reviewColumns: options.reviewColumns,
    requiredPreMergeStepIds: options.requiredPreMergeStepIds,
    mergeContent: options.mergeContent,
    /*
    FNXC:HumanMergeApproval 2026-09-17-18:09:
    FN-514 — this helper answers "is this card blocked by anything OTHER than where it sits?", and
    its callers are recovery paths for work that has ALREADY LANDED. A lock appearing in history
    cannot un-land that work, so reporting it here would only park proven delivery as failed.
    */
    skipHumanMergeApproval: true,
    staleReviewCallbackWaiver: options.staleReviewCallbackWaiver,
  });
}

/*
FNXC:MergeConfirmedFinalization 2026-08-23-21:40 (FN-9193 aftermath — the wedge that outlived the race):
A CARD WHOSE BRANCH IS ALREADY ON THE TARGET MUST ALWAYS BE ABLE TO FINALIZE. FN-9193 landed
eaa1d47c on main and was then left `mergeConfirmed: true` WITH incomplete steps, because a Code
Review revision request reset its steps while the approved merge was in flight. Every finalization
site evaluated `getTaskHardMergeBlocker`, which counts incomplete steps, so the card could never
reach `done` — it sat `failed` re-reading its own contradiction for five hours, and a RESTART made it
strictly worse: replanning issued seven fresh `pending` steps, so the retry that was supposed to
rescue the card re-created the exact condition blocking it. A self-defeating loop with no exit.

Incomplete steps are not a safety property here. Holding the card out of `done` does not un-merge
anything; the code is live on the target branch either way. The only thing the hold buys is an
inconsistent board and an alarming failed card. Landing proof is established BEFORE this check by
the callers' `hasDurableMergeProof` / reachability verification, so this is not a laundering path:
`mergeConfirmed` alone never reaches here.

What still blocks: a failed or pending PRE-MERGE workflow step (a review that actually rejected this
content is a real signal even post-landing, and the operator-bypass path exists for it). What no
longer blocks: incomplete `steps`, which describe implementation work that the landed branch has
already superseded. Callers must surface the unfinished steps rather than silently dropping them.
*/
export function getMergeConfirmedFinalizationBlocker(
  task: Pick<Task, "column" | "paused" | "status" | "error" | "steps" | "workflowStepResults" | "mergeDetails">,
  options: { reviewColumns?: ReadonlySet<string>; requiredPreMergeStepIds?: ReadonlySet<string> } = {},
): string | undefined {
  /*
  FNXC:MergeConfirmedFinalization 2026-08-23-17:55:
  THE EXEMPTION NEEDS A DURABLE MERGE RECORD, not merely a belief that content landed. Two nearby
  paths look similar and are not:

    - FN-9193's shape: `mergeConfirmed` with the landed `commitSha` — this engine performed the
      merge and recorded it. Incomplete steps here describe work the landed branch superseded, so
      they must not hold the card.
    - The content-scan recovery (`recoverAlreadyMergedReviewTasks`): mergeDetails is ABSENT and the
      sweep infers landing by finding matching content on the base branch, then synthesizes a
      record. That heuristic can match a cherry-pick or a similar commit, so exempting steps there
      would launder a genuinely unfinished task to `done` on a guess. Its own reliability test
      (`landed-content-soft-blocker.real-git.test.ts`) pins that distinction: soft blockers clear,
      incomplete steps hold.

  A no-op merge with no commit sha also fails this test, which is what the executor's no-op branch
  in `merge-confirmed-finalize.ts` depends on.
  */
  const hasDurableMergeRecord = task.mergeDetails?.mergeConfirmed === true
    && typeof task.mergeDetails.commitSha === "string"
    && task.mergeDetails.commitSha.length > 0;
  /*
  FNXC:MergeConfirmedFinalization 2026-08-23-09:38:
  Forward the resolved review-lane context explicitly so finalization keeps project workflow semantics and the lane-wiring ratchet can prove the seam is active.
  */
  return getTaskHardMergeBlocker(hasDurableMergeRecord ? { ...task, steps: [] } : task, {
    reviewColumns: options.reviewColumns,
    requiredPreMergeStepIds: options.requiredPreMergeStepIds,
  });
}

/** Non-terminal steps on a card being finalized after a proven merge — recorded, never silently dropped. */
export function getUnfinishedStepTitles(task: Pick<Task, "steps">): string[] {
  return (task.steps ?? [])
    .filter((step) => NON_TERMINAL_STEP_STATUSES.has(step.status))
    .map((step, index) => step.name?.trim() || `step ${index + 1}`);
}

export function getTaskDoneBypassBlocker(
  task: Pick<Task, "noCommitsExpected" | "mergeDetails" | "prInfo" | "prInfos">,
): string | undefined {
  if (task.noCommitsExpected === true) return undefined;
  if (task.mergeDetails?.mergeConfirmed === true) return undefined;
  if (task.prInfo?.status === "merged") return undefined;
  if (task.prInfos?.some((pr) => pr.status === "merged")) return undefined;
  return TASK_DONE_BYPASS_BLOCKER_MESSAGE;
}

export function isTaskReadyForMerge(
  task: Pick<Task, "column" | "paused" | "status" | "error" | "steps" | "workflowStepResults" | "repositoryScope">,
  options: {
    reviewColumns?: ReadonlySet<string>;
    requiredPreMergeStepIds?: ReadonlySet<string>;
    mergeContent?: MergeContentDescriptor;
  } = {},
): boolean {
  /*
  FNXC:WorkflowLifecycleColumns 2026-08-29-23:50:
  Forward each resolved lane input by name rather than spreading `options` through.
  #3514 wrote it this way so the lane-wiring census can prove the seam is active; a
  later merge of origin/main resolved the conflict back to the wholesale forward, and
  because a bare `options` pass reads as an unwired call site the ratchet went red on
  main — failing the Lint gate on every open PR at once, none of which had touched
  this file. Keep the arguments explicit: the census reads call sites, not types.
  */
  return getTaskMergeBlocker(task, {
    reviewColumns: options.reviewColumns,
    requiredPreMergeStepIds: options.requiredPreMergeStepIds,
    mergeContent: options.mergeContent,
  }) === undefined;
}

export interface TaskCompletionBlockerOptions {
  /**
   * Resolves a task reference so completion gating can distinguish live blockers
   * from stale `blockedBy` markers. Missing tasks and blockers already in
   * `done`/`archived` are treated as non-blocking.
   */
  resolveTask?: (taskId: string) => Promise<Pick<Task, "id" | "column"> | null | undefined>;
  /*
  FNXC:WorkflowLifecycleColumns 2026-07-31-00:20 (batch-core feed):
  Per-blocker resolved lane vocabulary, keyed by the BLOCKER's task id — not the blocked task's.
  A dependency lives on its own board and its own workflow decides when it is finished.

  Shaped and named to match `DependencySatisfactionColumns` in the scheduler so the two answers to
  "is this dependency satisfied?" read identically at both call sites. It is not the same TYPE only
  because that one lives in `@fusion/engine`, which core cannot import.

  A blocker missing from the map keeps the legacy literals, which is why the map is per-id rather
  than a flat pair of sets: a board spanning workflows must not have one dependency's `done` column
  answer for another's.
  */
  satisfactionColumnsByTaskId?: ReadonlyMap<string, { terminal: ReadonlySet<string>; review: ReadonlySet<string> }>;
}

/*
FNXC:WorkflowLifecycleColumns 2026-07-31-00:20 (batch-core feed):
The two dependency questions, resolved against the DEPENDENCY's own workflow.

Keyed on the literals, a blocker that had genuinely finished on a renamed board never counted as
terminal, so `blockedBy` never cleared and the blocked task waited forever. Nothing errors and
nothing retries — the card simply never becomes eligible, which is the failure mode this whole
program keeps finding.

They are SEPARATE because the two gates genuinely differ: a hard `blockedBy` marker clears only on
terminal (complete/archived), while a declared dependency also clears once it reaches REVIEW — the
work is done even though the merge has not landed. Collapsing them would either strand every
dependent behind an unmerged dependency or release blocked cards too early.
*/
function isDependencyTerminal(
  dependency: Pick<Task, "id" | "column">,
  options: TaskCompletionBlockerOptions,
): boolean {
  const columns = options.satisfactionColumnsByTaskId?.get(dependency.id);
  /* DELIBERATE-LITERAL — the unconverted-caller default, reviewed 2026-07-31-00:20. */
  if (!columns) return dependency.column === "done" || dependency.column === "archived";
  return columns.terminal.has(dependency.column);
}

function isDependencySatisfied(
  dependency: Pick<Task, "id" | "column">,
  options: TaskCompletionBlockerOptions,
): boolean {
  const columns = options.satisfactionColumnsByTaskId?.get(dependency.id);
  /* DELIBERATE-LITERAL — the same documented default, reviewed 2026-07-31-00:20. */
  if (!columns) {
    return dependency.column === "done" || dependency.column === "in-review" || dependency.column === "archived";
  }
  return columns.terminal.has(dependency.column) || columns.review.has(dependency.column);
}

/**
 * Returns a human-readable reason when a task should not be treated as
 * successfully complete yet. Undefined means the task can be finalized.
 *
 * This is intentionally conservative: if dependency state cannot be resolved,
 * the helper only blocks when the task itself carries enough state to prove
 * completion is unsafe (`blockedBy`).
 */
export async function getTaskCompletionBlocker(
  task: Pick<Task, "blockedBy" | "dependencies">,
  options: TaskCompletionBlockerOptions = {},
): Promise<string | undefined> {
  const blockedBy = task.blockedBy?.trim();
  if (blockedBy) {
    if (!options.resolveTask) {
      return `task is blocked by ${blockedBy}`;
    }

    const blocker = await options.resolveTask(blockedBy);
    if (blocker && !isDependencyTerminal(blocker, options)) {
      return `task is blocked by ${blockedBy}`;
    }
  }

  const dependencies = task.dependencies ?? [];
  if (dependencies.length === 0 || !options.resolveTask) {
    return undefined;
  }

  const unresolvedDependencies: string[] = [];

  for (const dependencyId of dependencies) {
    const dependency = await options.resolveTask(dependencyId);
    if (!dependency || !isDependencySatisfied(dependency, options)) {
      unresolvedDependencies.push(dependencyId);
    }
  }

  if (unresolvedDependencies.length > 0) {
    return `task has unresolved dependencies: ${unresolvedDependencies.join(", ")}`;
  }

  return undefined;
}

/*
FNXC:StepResume 2026-07-19-21:34:
Operator escape hatch for in-review tasks with permanently pending workflow steps.
Finds the latest pre-merge workflow step in pending status so the operator can
then resume/bypass it. Does not consider post-merge steps.
*/
export function findPendingPreMergeStep(
  task: Pick<Task, "workflowStepResults">,
): WorkflowStepResult | undefined {
  if (!task.workflowStepResults) return undefined;

  const pendingPreMerge = task.workflowStepResults.filter(
    (step) => step.phase !== "post-merge" && step.status === "pending",
  );

  if (pendingPreMerge.length === 0) return undefined;

  // Return the newest pending pre-merge step (by startedAt, descending)
  return pendingPreMerge.sort(
    (a, b) => new Date(b.startedAt ?? 0).getTime() - new Date(a.startedAt ?? 0).getTime(),
  )[0];
}
