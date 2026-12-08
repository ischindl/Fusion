/**
 * FNXC:CodeOrganization 2026-08-03-15:40:
 * handoffTaskToReview peeled from TaskExecutor (U4).
 *
 * Stable completion handoff into review: optional feature-video, workflow
 * completion summary, handoffToReview store transition, and merge-request
 * contract shadow markers. Failed execution must not use this path.
 *
 * Stable handoff reasons on task:handoff audit events (keep greppable for
 * executor/self-healing forensics): review-handoff-requested, completed-task-recovered,
 * step-session-completed, paused-after-completion, fn_task_done, fn_task_done-retry-completed.
 *
 * FNXC:WorkflowLifecycle 2026-06-29-11:20:
 * Failed execution is not a review handoff. Error paths must either requeue
 * executable work for resume or fail in-place; `in-review` is reserved for
 * clean completion handoffs.
 */
import type { ResolvedTaskOutputLanguage, Task, TaskDetail, TaskStore } from "@fusion/core";
import { isMergeRequestContractShadowEnabled, resolveAgentActivityAttribution, WEDGE_RENOTIFY_COOLDOWN_MS } from "@fusion/core";
import { ensureWorkflowCompletionSummary } from "../workflows/workflow-completion-summary.js";
import { executorLog } from "../logger.js";
import { generateSyntheticRunId, type EngineRunContext } from "../util/run-audit.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
/*
FNXC:ReviewEntryDeliveryProof 2026-12-07-21:52 (RUFU-516):
Door 2 of the review-admission repair. The graph node-entry door (Door 1) guards the crossing the
GRAPH makes; this door guards the crossing the EXECUTOR makes at completion: `handoffToReview` is the
stable choke point every clean-completion path funnels through, and it was the one door that could
move a zero-commit card into review with no delivery proof behind it. The proof provider is OPTIONAL:
absent in fakes means "no door", so every existing test that asserts handoff-to-review behaviour
stays green unless it opts in. The verdict renders from the same pure leaf + refusal-text factory as
Door 1, so one `action` string groups every narration of this refusal class.
*/
import {
  reviewEntryDeliveryRefusalText,
  type ReviewEntryDeliveryProofVerdict,
} from "../workflows/review-entry-delivery-proof.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirror TaskExecutor method surface
type AnyFn = (...args: any[]) => any;

export type HandoffTaskToReviewDeps = {
  store: TaskStore;
  getRunContextFor: (taskId: string) => EngineRunContext | undefined;
  generateCompletionFeatureVideo: AnyFn;
  /*
  FNXC:ReviewEntryDeliveryProof 2026-12-07-21:52 (RUFU-516, Door 2):
  The delivery-proof provider. When present, a refusal means the handoff is DECLINED in place: the
  card stays in its current column, no `handoffToReview` store write happens, and no status is
  written by this door (status is not this door's to write). The provider receives the task the
  caller is handing off and answers a verdict; a throw degrades open inside the guard. Absent → no
  door, byte-identical to the pre-fix shape.
  */
  reviewEntryDeliveryProof?: (task: Task) => Promise<ReviewEntryDeliveryProofVerdict>;
};

export async function handoffTaskToReview(
  deps: HandoffTaskToReviewDeps,
  task: Task,
  reason: string,
  runId = deps.getRunContextFor(task.id)?.runId,
  outputLanguage?: ResolvedTaskOutputLanguage,
): Promise<Task> {
  const agentId = deps.getRunContextFor(task.id)?.agentId;
  /*
  FNXC:ReviewEntryDeliveryProof 2026-12-07-21:52 (RUFU-516, Door 2):
  The guard runs FIRST — before the feature video, before the completion summary, before any store
  write — because every one of those is work a refused handoff must not spend. On refusal this writes
  exactly two things and changes nothing else: ONE windowed History line per (card, refusal code)
  naming the gate, code, owner, and retry path (the shared sentence factory), and ONE ids-only
  run-audit row through the bounded seam. It returns the task UN-handed-off: the caller's completion
  claim is declined, the card stays reachable where it stands, and no lane is moved backward — the
  refusal is a door decision, never a lifecycle verdict.
  */
  if (deps.reviewEntryDeliveryProof) {
    let verdict: ReviewEntryDeliveryProofVerdict | undefined;
    try {
      verdict = await deps.reviewEntryDeliveryProof(task);
    } catch {
      // A provider that throws is a provider that could not measure: degrade open, never refuse.
      verdict = undefined;
    }
    if (verdict && !verdict.allowed) {
      const text = reviewEntryDeliveryRefusalText({ gate: "handoff-to-review", code: verdict.code });
      executorLog.warn(`${task.id}: ${text.action} (gate=handoff-to-review code=${verdict.code}) — handoff declined in place`);
      try {
        await deps.store.logEntryOnce(task.id, {
          action: text.action,
          outcome: text.outcome,
          dedupeKey: `review-entry-refused:${verdict.code}`,
          windowMs: WEDGE_RENOTIFY_COOLDOWN_MS,
        });
      } catch (err) {
        executorLog.warn(`${task.id}: review-entry refusal History line failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      await emitBoundedRunAudit(deps.store, {
        taskId: task.id,
        agentId: "executor",
        runId: generateSyntheticRunId("review-entry-delivery-proof", task.id),
        domain: "database",
        mutationType: "task:column-entry-refused-review-role",
        target: task.id,
        metadata: { taskId: task.id, gate: "handoff-to-review", code: verdict.code },
      });
      return task;
    }
  }
  await deps.generateCompletionFeatureVideo(task);
  if (reason.startsWith("workflow-")) {
    /*
     * FNXC:TaskOutputLanguage 2026-08-19-16:14:
     * A graph handoff can finish long after its agent session starts. Its missing-summary
     * fallback must use that invocation's resolved target, not mutable project settings.
     */
    await ensureWorkflowCompletionSummary(deps.store, task as TaskDetail, {
      reason,
      runId,
      originalInput: task.description,
      outputLanguage,
    }).catch((error: unknown) => {
      executorLog.warn(`${task.id}: failed to record workflow completion summary: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  const handedOff = await deps.store.handoffToReview(task.id, {
    ownerAgentId: agentId ?? null,
    evidence: {
      reason,
      runId,
      agentId,
    },
  });

  const settings = await deps.store.getSettings();
  if (isMergeRequestContractShadowEnabled(settings)) {
    deps.store.setCompletionHandoffAcceptedMarker(task.id, {
      source: `executor:${reason}`,
    });
    await deps.store.upsertMergeRequestRecord(task.id, {
      state: handedOff.autoMerge === false ? "manual-required" : "queued",
    });
  }

  // FNXC:AgentActivityStream 2026-08-09-09:09 (restored 2026-08-15-22:15 after wave-18 shell-ification dropped it):
  // FN-8864 durable task:handed-off activity at the review-handoff choke point; monitoring never blocks handoff.
  try { await deps.store.recordAgentActivity({ type: "task:handed-off", attributionClaim: resolveAgentActivityAttribution([{ id: agentId ?? task.assignedAgentId ?? "executor", provenance: agentId || task.assignedAgentId ? "roster" : "lane" }], "executor"), taskId: task.id, occurredAt: new Date().toISOString(), discriminator: `${runId ?? ""}:${reason}`, metadata: { runId, reason, source: "executor" } }); } catch { /* monitoring never blocks review handoff */ }
  return handedOff;
}
