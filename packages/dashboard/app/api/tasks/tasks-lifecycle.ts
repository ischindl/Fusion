/**
 * FNXC:CodeOrganization 2026-07-16-12:00:
 * Task lifecycle client API (promote/delete/merge/pause/plan) peeled from legacy.ts.
 */
import type {
  Task,
  MergeResult,
  BranchGroup,
  BranchGroupPrState,
  PlannerOverseerRuntimeSnapshot,
  PlannerInterventionEntry,
} from "@fusion/core";
import { api } from "../client/client.js";
import { withProjectId } from "../client/health.js";
import type { DeleteTaskOptions, ArchiveTaskOptions } from "./tasks.js";
import type { ArchiveAllDoneResult } from "@fusion/core";

/**
 * Manually promote a held card out of its hold column (U9).
 *
 * FNXC:WorkflowScheduling 2026-08-29-00:24:
 * FN-245 removes the browser client's force option. Every promote request is a
 * normal release attempt, so an unplanned or approval-held card remains held
 * until its planning gates genuinely complete.
 */
export function promoteTask(id: string, projectId?: string): Promise<Task> {
  return api<Task>(withProjectId(`/tasks/${id}/promote`, projectId), {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/**
 * Soft-deletes a task by setting `deletedAt` server-side while preserving the row/artifacts,
 * and keeping the task ID reserved.
 *
 * `removeDependencyReferences` allows forced delete by first removing incoming dependency links.
 * `githubIssueAction` controls linked issue behavior (`close`, `delete`, or `leave`) during deletion.
 *
 * This endpoint never hard-removes the persisted row or task artifacts.
 */
export function deleteTask(id: string, projectId?: string, options?: DeleteTaskOptions): Promise<Task> {
  const search = new URLSearchParams();
  if (options?.removeDependencyReferences) {
    search.set("removeDependencyReferences", "true");
  }
  if (options?.removeLineageReferences) {
    search.set("removeLineageReferences", "true");
  }
  if (options?.githubIssueAction) {
    search.set("githubIssueAction", options.githubIssueAction);
  }
  // FNXC:TaskLifecycle 2026-07-16-12:00:
  // FN-5233 route reads delete modifiers from query params, including allowResurrection.
  if (options?.allowResurrection) {
    search.set("allowResurrection", "true");
  }

  const suffix = search.size > 0 ? `?${search.toString()}` : "";
  return api<Task>(withProjectId(`/tasks/${id}${suffix}`, projectId), { method: "DELETE" });
}

export function mergeTask(id: string, projectId?: string): Promise<MergeResult> {
  return api<MergeResult>(withProjectId(`/tasks/${id}/merge`, projectId), { method: "POST" });
}

export interface BranchGroupMemberSummary {
  taskId: string;
  title: string;
  column: Task["column"];
  landed: boolean;
}

export interface BranchGroupReviewAdvisory {
  taskId: string;
  workflowStepId: string;
  workflowStepName: string;
  status: "passed" | "failed" | "advisory_failure" | "skipped" | "pending";
  verdict?: "APPROVE" | "APPROVE_WITH_NOTES" | "REVISE";
  notes?: string;
  findings: Array<{ id: string; title: string; body: string; filePath?: string; line?: number; severity?: "low" | "medium" | "high" | "critical" }>;
}

export interface BranchGroupSummary extends BranchGroup {
  members: BranchGroupMemberSummary[];
  advisories: BranchGroupReviewAdvisory[];
  completion: {
    landed: number;
    total: number;
    complete: boolean;
  };
}

export interface PromoteBranchGroupResult {
  groupId: string;
  status?: BranchGroup["status"];
  prState?: BranchGroupPrState;
  prNumber?: number;
  prUrl?: string;
}

export function apiListBranchGroups(projectId?: string, status?: BranchGroup["status"]): Promise<{ groups: BranchGroupSummary[] }> {
  const search = new URLSearchParams();
  if (status) search.set("status", status);
  const suffix = search.size > 0 ? `?${search.toString()}` : "";
  return api<{ groups: BranchGroupSummary[] }>(withProjectId(`/branch-groups${suffix}`, projectId));
}

export function apiGetBranchGroup(id: string, projectId?: string): Promise<{ group: BranchGroupSummary }> {
  return api<{ group: BranchGroupSummary }>(withProjectId(`/branch-groups/${id}`, projectId));
}

export function apiAssignTaskBranchGroup(
  payload: { taskId: string; groupId?: string | null; branchName?: string },
  projectId?: string,
): Promise<{ taskId: string; groupId: string | null }> {
  return api<{ taskId: string; groupId: string | null }>(withProjectId("/branch-groups/assign", projectId), {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function apiPromoteBranchGroup(id: string, projectId?: string): Promise<PromoteBranchGroupResult> {
  return api<PromoteBranchGroupResult>(withProjectId(`/branch-groups/${id}/promote`, projectId), {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function apiAbandonBranchGroup(id: string, projectId?: string): Promise<{ groupId: string; group: BranchGroupSummary }> {
  return api<{ groupId: string; group: BranchGroupSummary }>(withProjectId(`/branch-groups/${id}/abandon`, projectId), {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export type RecoverBranchBindingOutcome =
  | { taskId: string; result: "applied"; branch: string; aheadCount: number; integrationBase: string; previousBranch: string | null }
  | { taskId: string; result: "skipped"; reason: "binding-intact" | "no-live-branch" | "ambiguous-candidates" | "no-unique-work"; candidates?: Array<{ branch: string; aheadCount: number }> };

export interface TaskRetryOptions {
  preserveWork?: boolean;
}

/*
FNXC:ColumnRestart 2026-09-17-09:16:
FN-499: Retry accepts the operator's preserve-work choice using the same options-second,
projectId-last contract as resetTask and duplicateTask. The JSON body and its Content-Type are sent
ONLY when the operator opted in, so the historical bodyless POST — used by every existing caller and
by external HTTP clients — stays byte-identical on the wire.
*/
export function retryTask(
  id: string,
  options?: TaskRetryOptions,
  projectId?: string,
): Promise<Task> {
  return api<Task>(withProjectId(`/tasks/${id}/retry`, projectId), {
    method: "POST",
    ...(options?.preserveWork === true
      ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ preserveWork: true }) }
      : {}),
  });
}

/*
FNXC:ReviewLaneBypass 2026-07-09-00:00:
Operator/privileged review-lane bypass primitive (FN-7720). Bypasses the latest
failed pre-merge review step of an in-review task so it can advance past the
gate; a non-empty `reason` is mandatory and audited server-side. Mirrors
`retryTask`'s client shape.
*/
export function bypassReview(id: string, reason: string, projectId?: string): Promise<Task> {
  return api<Task>(withProjectId(`/tasks/${id}/bypass-review`, projectId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason }),
  });
}

/*
FNXC:WorkflowStepResume 2026-09-20-05:01:
This dashboard-only client calls the trusted REST bridge for an operator's explicit recovery reason.
The server owns actor attribution and TaskStore owns eligibility, so this function carries only the
selected workflow-step ID and reason through the project-scoped lifecycle transport.
*/
export function resumeWorkflowStep(id: string, stepId: string, reason: string, projectId?: string): Promise<Task> {
  return api<Task>(withProjectId(`/tasks/${id}/steps/${encodeURIComponent(stepId)}/resume`, projectId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason }),
  });
}

export function relaunchCliSession(sessionId: string, projectId?: string): Promise<{ ok: boolean; taskId?: string }> {
  return api<{ ok: boolean; taskId?: string }>(
    withProjectId(`/cli-sessions/${encodeURIComponent(sessionId)}/relaunch`, projectId),
    { method: "POST" },
  );
}

export function recoverBranchBinding(id: string, projectId?: string): Promise<RecoverBranchBindingOutcome> {
  return api<RecoverBranchBindingOutcome>(withProjectId(`/tasks/${id}/recover-branch-binding`, projectId), { method: "POST" });
}

export interface TaskResetOptions {
  description?: string;
}

/*
FNXC:TaskReset 2026-08-28-16:31:
Reset deliberately uses the same options-second, projectId-last contract as duplicateTask and every host prop. The hook alone owns projectId; placing an options object in that slot would let withProjectId silently encode it as `[object Object]` while dropping the description from the request body.
*/
export function resetTask(
  id: string,
  options?: TaskResetOptions,
  projectId?: string,
): Promise<Task> {
  const description = options?.description;
  return api<Task>(withProjectId(`/tasks/${id}/reset`, projectId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(description === undefined ? { confirm: true } : { confirm: true, description }),
  });
}

export function duplicateTask(
  id: string,
  options?: { workflowId?: string },
  projectId?: string,
): Promise<Task> {
  const workflowId = options?.workflowId;
  return api<Task>(withProjectId(`/tasks/${id}/duplicate`, projectId), {
    method: "POST",
    ...(workflowId
      ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workflowId }) }
      : {}),
  });
}

/*
FNXC:CrossProjectHandoff 2026-09-09-05:03 (RUFU-203):
Cross-project transfer client. A transfer is a COPY with bidirectional pointers, never a row move
(partition-key reasoning at the server helper). `targetProjectId` must be a locally registered
project; the server answers 409 with `details.reason:"target-unresolvable"` (ApiRequestError.details)
for anything else — callers must show that named reason, not a generic failure toast.
*/
export type TaskTransferDisposition = "keep-transferred" | "keep-unchanged";

export interface TaskTransferResult {
  targetTaskId: string;
  targetProjectId: string;
  targetProjectName: string;
  targetColumn: string;
  /** True when the proposal claim already existed and the canonical target card was replayed. */
  deduped: boolean;
  copiedAttachmentCount: number;
  /** Attachments skipped (unreadable/oversized) — a gap surfaced, never silently dropped. */
  skippedAttachmentCount: number;
}

export function transferTask(
  id: string,
  options: { targetProjectId: string; disposition?: TaskTransferDisposition },
  projectId?: string,
): Promise<TaskTransferResult> {
  return api<TaskTransferResult>(withProjectId(`/tasks/${id}/transfer`, projectId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ targetProjectId: options.targetProjectId, disposition: options.disposition }),
  });
}

/**
 * Live status for one `transferredTo` pointer on a source card. Unresolvable pointers come back
 * with `targetAvailable:false` and a named `error` — the badge explains the dark target instead
 * of shrinking it.
 */
export interface HandoffTargetStatus {
  projectId: string;
  projectName: string;
  taskId: string;
  transferredAt: string;
  targetAvailable: boolean;
  column?: string;
  status?: string;
  error?: string;
}

export function fetchHandoffStatus(id: string, projectId?: string): Promise<{ handoffs: HandoffTargetStatus[] }> {
  return api<{ handoffs: HandoffTargetStatus[] }>(withProjectId(`/tasks/${id}/handoff-status`, projectId), { method: "GET" });
}

/*
FNXC:TaskQueueOrder 2026-09-17-12:07:
FN-509's Boost client. The SERVER is the authority for the rank: this returns the canonical task row
and the caller writes THAT into its cache, rather than optimistically reordering and hoping.

`requestId` makes a retried network call idempotent — the same id re-reads the existing rank instead
of minting a new sequence — while a genuinely new click must carry a new id, because a second click
after another card was boosted is a real new intention to reclaim the head.

The optional `expectedColumn`/`expectedColumnEntryAt` are the stale-click fence: a card that moved
between render and click is refused with 409 rather than boosted in a lane the operator never saw.
*/
export function boostTask(
  id: string,
  input: { requestId: string; expectedColumn?: string; expectedColumnEntryAt?: string },
  projectId?: string,
): Promise<Task> {
  return api<Task>(withProjectId(`/tasks/${id}/boost`, projectId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function pauseTask(id: string, projectId?: string): Promise<Task> {
  return api<Task>(withProjectId(`/tasks/${id}/pause`, projectId), { method: "POST" });
}

export function unpauseTask(id: string, projectId?: string): Promise<Task> {
  return api<Task>(withProjectId(`/tasks/${id}/unpause`, projectId), { method: "POST" });
}

/*
FNXC:PlannerOversight 2026-07-04-17:00:
FN-7517 task-detail planner-overseer controls. `nudgeOverseer` asks the
engine to inject one steering-guidance comment into the task's currently
watched stage right now (guidance-only — never a merge/PR/destructive side
effect); `stopOverseer` disables active oversight for the task (writes the
per-task `plannerOversightLevel: "off"` override); `explainOverseer` is a
read of the current overseer runtime state (watched stage, reason, last
action, attempt count/limit) for the "explain current action" panel. Each
returns an `applied: false`/`snapshot: null` style result rather than
throwing when oversight is off/inactive or the engine runtime is
unavailable — callers should treat that as a normal disabled state, not an
error toast.
*/
export interface OverseerControlResult {
  applied: boolean;
  reason: string;
  task?: Task;
}

export function nudgeOverseer(id: string, projectId?: string): Promise<OverseerControlResult> {
  return api<OverseerControlResult>(withProjectId(`/tasks/${id}/overseer/nudge`, projectId), { method: "POST" });
}

export function stopOverseer(id: string, projectId?: string): Promise<OverseerControlResult> {
  return api<OverseerControlResult>(withProjectId(`/tasks/${id}/overseer/stop`, projectId), { method: "POST" });
}

export function explainOverseer(id: string, projectId?: string): Promise<{ snapshot: PlannerOverseerRuntimeSnapshot | null }> {
  return api<{ snapshot: PlannerOverseerRuntimeSnapshot | null }>(withProjectId(`/tasks/${id}/overseer/explain`, projectId), { method: "GET" });
}

/*
FNXC:PlannerOversight 2026-07-04-18:00:
FN-7519 read-only client fetch for the planner-intervention timeline. Mirrors
`explainOverseer`'s pattern; never mutates state and resolves to an empty
array when the task has no recorded interventions.
*/
export function fetchPlannerInterventionTimeline(id: string, projectId?: string): Promise<{ entries: PlannerInterventionEntry[] }> {
  return api<{ entries: PlannerInterventionEntry[] }>(withProjectId(`/tasks/${id}/overseer/interventions`, projectId), { method: "GET" });
}

/*
FNXC:TaskRevert 2026-07-05-00:00 (FN-7525):
Client-side contract for `POST /tasks/:id/revert` (route owned by FN-7523/
FN-7524/FN-7547/FN-7548 — see the `FNXC:TaskRevert` block in
`register-task-workflow-routes.ts`). This is a discriminated union, NOT a
`Task` — the source task's column/status is never mutated by this call; the
caller (useTasks' `revertTask` op) refreshes the task list afterward so any
newly-created revert commit / AI-undo task becomes visible, without patching
the source task's column directly.
*/
export interface RevertTaskWorkspaceRepoResult {
  repo: string;
  classification?: string;
  revertCommitSha?: string;
  conflicts?: unknown;
  alreadyReverted?: boolean;
}

export interface RevertTaskGitResult {
  mode: "git";
  clean: boolean;
  revertCommitSha?: string;
  revertCommitShas?: string[];
  conflicts?: unknown;
  alreadyReverted?: boolean;
  unsupported?: boolean;
  needsHuman?: boolean;
  reason?: string;
  workspace?: { repos: RevertTaskWorkspaceRepoResult[] };
}

export interface RevertTaskAiResult {
  mode: "ai";
  createdTaskId: string;
  alreadyOpen?: boolean;
}

export type RevertTaskResult = RevertTaskGitResult | RevertTaskAiResult;

export interface RevertTaskOptions {
  mode?: "git" | "ai" | "auto";
  granularity?: "squash" | "per-sha";
}

export function revertTask(id: string, projectId?: string, body?: RevertTaskOptions): Promise<RevertTaskResult> {
  return api<RevertTaskResult>(withProjectId(`/tasks/${id}/revert`, projectId), {
    method: "POST",
    body: JSON.stringify(body ?? {}),
  });
}

/*
FNXC:ForkedProductLine 2026-12-02-06:40 (RUFU-564):
Replaced a note that claimed this client was "intentionally NOT kept" because "this line retired
task archiving — the `/tasks/archive-all-done` route 404s here and no dashboard caller exists". Both
halves of that claim were the fork's misreading of upstream's archive HARDENING (FN-9187) as an
upstream removal (d3204c1eeb is not an ancestor of origin/main): the routes, the store methods, the
settings, and the i18n strings all stayed on this line, and the CLI documented `fn task archive`.
The three writes below are the lane's complete client surface, re-adopted in upstream's shape.
*/

/*
FNXC:ForkedProductLine 2026-12-02-06:40 (RUFU-564):
Per-card archive. `removeLineageReferences` is sent as a query parameter because the route reads it
from the query; it is the recovery for `TaskHasLineageChildrenError`, which names unlinking the
children's source-parent references as the only way to archive a parent that still has live children.
The transition is NOT a board move: the server refuses a move into an archived lane, so the caller
must never reach for `moveTask` to emulate it.
*/
export function archiveTask(id: string, projectId?: string, options?: ArchiveTaskOptions): Promise<Task> {
  const search = new URLSearchParams();
  if (options?.removeLineageReferences) {
    search.set("removeLineageReferences", "true");
  }

  const suffix = search.size > 0 ? `?${search.toString()}` : "";
  return api<Task>(withProjectId(`/tasks/${id}/archive${suffix}`, projectId), { method: "POST" });
}

/*
FNXC:ForkedProductLine 2026-12-02-06:40 (RUFU-564):
Per-card un-archive. The server resolves the destination lane from the card's own history (it never
lands in a hard-coded "todo") and refuses to resurrect a soft-deleted or hard-archived card.
*/
export function unarchiveTask(id: string, projectId?: string): Promise<Task> {
  return api<Task>(withProjectId(`/tasks/${id}/unarchive`, projectId), { method: "POST" });
}

/*
FNXC:ArchiveConfirmGate 2026-07-26-16:30 (upstream) / re-adopted 2026-12-02-06:40 (RUFU-564):
The bulk archive route requires an explicit `{ confirm: true }` body (400 without it) so non-UI
callers cannot silently sweep the Done column. The UI's own user-facing confirmation happens before
this client call; this body is the machine-level ack. The result is `{ archived, skipped }`: a
skipped card is a card the server refused to archive (live execution, an active checkout, a lineage
child), and a caller that drops `skipped` would report a partial sweep as a complete one.
*/
export function archiveAllDone(projectId?: string): Promise<ArchiveAllDoneResult> {
  return api<{ archived: Task[]; skipped?: ArchiveAllDoneResult["skipped"] }>(withProjectId("/tasks/archive-all-done", projectId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  }).then((response) => ({ archived: response.archived, skipped: response.skipped ?? [] }));
}

/*
FNXC:TaskRevert 2026-09-15-10:00 (FN-416):
Client contract for `POST /tasks/:id/revert/restore` — the context-menu "Restore revert" action
that replaced the reverted card's Delete/Revise buttons. Like `revertTask` this is a discriminated
union, NOT a `Task`: the route never moves the source task, it only stamps the additive
`restoredAt` marker that makes the Reverted badge disappear.
*/
export interface RestoreTaskRevertGitResult {
  mode: "git";
  clean?: boolean;
  restoreCommitSha?: string;
  restoreCommitShas?: string[];
  conflicts?: unknown;
  alreadyRestored?: boolean;
  unsupported?: boolean;
  needsHuman?: boolean;
  reason?: string;
}

export interface RestoreTaskRevertAiResult {
  mode: "ai";
  createdTaskId: string;
  alreadyOpen?: boolean;
}

export type RestoreTaskRevertResult = RestoreTaskRevertGitResult | RestoreTaskRevertAiResult;

export interface RestoreTaskRevertOptions {
  mode?: "git" | "ai" | "auto";
}

export function restoreTaskRevert(
  id: string,
  projectId?: string,
  body?: RestoreTaskRevertOptions,
): Promise<RestoreTaskRevertResult> {
  return api<RestoreTaskRevertResult>(withProjectId(`/tasks/${id}/revert/restore`, projectId), {
    method: "POST",
    body: JSON.stringify(body ?? {}),
  });
}

/*
FNXC:HumanPlanApproval 2026-09-15-06:24:
FN-408 — both decisions may carry an operator message: an approval note becomes implementation
context, a rejection message becomes planner feedback. `expectedPlanFingerprint`/`expectedEpisodeId`
make a decision opened in a stale tab fail loudly instead of validating a plan the operator never
read, and `requestId` makes a double submit idempotent. All fields are optional so the historical
two-argument call sites (ordinary plan-approval holds) keep working byte-identically.
*/
export interface PlanDecisionOptions {
  message?: string;
  requestId?: string;
  expectedPlanFingerprint?: string;
  expectedEpisodeId?: string;
}

function planDecisionInit(options?: PlanDecisionOptions): RequestInit {
  if (!options || Object.keys(options).length === 0) return { method: "POST" };
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options),
  };
}

export function approvePlan(id: string, projectId?: string, options?: PlanDecisionOptions): Promise<Task> {
  return api<Task>(withProjectId(`/tasks/${id}/approve-plan`, projectId), planDecisionInit(options));
}

export function rejectPlan(id: string, projectId?: string, options?: PlanDecisionOptions): Promise<Task> {
  return api<Task>(withProjectId(`/tasks/${id}/reject-plan`, projectId), planDecisionInit(options));
}


/** Dismiss one durable AI merge finding; this is intentionally separate from workflow-step bypass. */
export function dismissAiMergeReviewFinding(taskId: string, findingId: string, reason: string, projectId?: string): Promise<Task> {
  return api<Task>(withProjectId(`/tasks/${taskId}/ai-merge-review-findings/${findingId}/dismiss`, projectId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason }),
  });
}
