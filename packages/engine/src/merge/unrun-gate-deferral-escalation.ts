/*
FNXC:OwnerlessDeferralEscalation 2026-12-04-08:30 (RUFU-499):
An unrun-gate merge deferral used to be a log line and nothing else: `status` stayed null, no
`mergeRetries` was charged, the stall classifier deliberately reports no badge for this blocker class,
and the card could sit in Review for hours with a bounded trail and nobody able to act (RUFU-452: ~29 h).
RUFU-490 bounded the seed lane's own refusal but never escalated it, so a spent hold ledger produced the
same silence. This module is the escalation half: one owner-side surface reached from BOTH doors that can
raise the refusal - the queue-admission arm in `ProjectEngine.resolveMergeGateBlocker` (measured as the
dominant loop, because a card carrying the blocker is never dispatched and the typed door is never
reached) and the typed `PreMergeStepsNotRunError` arm in the merge dispatch. Two doors, one escalation,
so the two can never disagree about whether the recovery is spent or what the parked row looks like.

It is a module rather than `ProjectEngine` methods because that file is over its grandfathered
line-count ceiling and the ratchet says such a file may shrink but never grow; the escalation is also
directly testable here without driving a merge queue.
*/
import {
  findUnrunRequiredPreMergeStepIds,
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
  resolvePreMergeGateForTask,
  type TaskStore,
} from "@fusion/core";
import { diagnosticSignature, logDiagnosticOnce } from "../util/durable-diagnostic-log.js";
import {
  buildContinuationHoldBudgetExhaustedError,
  evaluateUnrunGateHoldExhaustion,
  type UnrunGateHoldExhaustion,
} from "./pre-merge-gate-reseed.js";

/**
 * Record who owns this deferral, and park the card when the automatic recovery has provably run out.
 *
 * The row is re-read here rather than trusted from the caller's projection: the auto-merge sweep resolves
 * the blocker from `listTasks` rows, and a per-card projection is exactly what RUFU-499 was filed over.
 * `readContinuationHoldLedger` reads the durable row for the same reason. Every read is `.catch`-bounded
 * to "unresolved", because a park is a disposition and a disposition needs evidence, not a guess.
 */
export async function surfaceUnrunGateDeferral(
  store: TaskStore,
  taskId: string,
  context: { requiredPreMergeStepIds?: ReadonlySet<string>; seedRefusal?: string } = {},
): Promise<void> {
  const task = await store.getTask(taskId).catch(() => null);
  let requiredPreMergeStepIds = context.requiredPreMergeStepIds;
  if (requiredPreMergeStepIds === undefined && task) {
    // Resolved here only for the door that has no gate resolution of its own. The queue-admission
    // caller passes its own set, keeping this escalation off the extra workflow read RUFU-588 names.
    const gate = await resolvePreMergeGateForTask(store, task.id, task.enabledWorkflowSteps, task)
      .catch(() => undefined);
    requiredPreMergeStepIds = gate?.requiredPreMergeStepIds ?? new Set<string>();
  }
  let missingGateIds: string[] = [];
  let exhaustion: UnrunGateHoldExhaustion = { exhausted: false, reason: "unreadable" };
  if (task && requiredPreMergeStepIds) {
    missingGateIds = findUnrunRequiredPreMergeStepIds(task, { requiredPreMergeStepIds });
    exhaustion = await evaluateUnrunGateHoldExhaustion(store, task, { requiredPreMergeStepIds });
  }
  /*
  The gate ids ride the History line and never the parked `error`: `isRecoverableUnrunGatePark` matches
  that field with `endsWith(PRE_MERGE_STEPS_NOT_RUN_BLOCKER)`, so a clause appended to it would un-recover
  the park, and the operator's bypass route resolves the gate through the same canonical sentence.
  */
  const gateClause = missingGateIds.length > 0
    ? ` - still missing a result row: ${missingGateIds.join(", ")} (no retry consumed)`
    : " (no retry consumed)";
  await logDiagnosticOnce(store, taskId, {
    action: `Merge deferred: ${PRE_MERGE_STEPS_NOT_RUN_BLOCKER} - waiting for the enabled pre-merge gate(s) to report${gateClause}`
      + (context.seedRefusal ? `; the automatic re-seed was refused (${context.seedRefusal}).` : ""),
    outcome: "MergeDeferredPendingPreMergeSteps",
    // The missing-gate SET is the episode: a gate that gains a row is a new fact worth one new line,
    // while the same set restated every ~7 minutes is the noise RUFU-643 removed. Both doors share the
    // key deliberately - one pass that trips both doors is one line, not two.
    dedupeKey: `merge-deferred:unrun-gate:${diagnosticSignature([...missingGateIds].sort().join(","))}`,
  });
  if (exhaustion.exhausted) {
    await parkUnrunGateDeferralExhaustion(store, taskId, exhaustion);
  }
}

/*
FNXC:OwnerlessDeferralEscalation 2026-12-04-08:30 (RUFU-499):
Convert the ownerless `status: null` shape INTO the parked class every recovery lane already reads.
The write is fenced on the live row rather than on the projection this pass read, because the merge
pump and the review lanes race constantly: a disposition that arrived in between wins and this arm
writes nothing (a park that overwrote a real status is the FN-9191 poison this lane exists to avoid).
No `mergeRetries` burn and no column move - the card keeps its lane and its retry budget, and the
only new fact is the one the filed symptom says is missing: a `status` and an `error` an operator can
see, act on, or bypass. `classifyUnrunGatePark` and `isRecoverableUnrunGatePark` admit the shape under
their existing contracts, so self-healing's park-repair arm re-probes the seed, is refused again by the
spent ledger, and raises the shipped `notifyUnrunGateParkWithheld` mailbox notice (RUFU-318) - the
notification half is reached by reuse, never by a new notify call from the door.
*/
async function parkUnrunGateDeferralExhaustion(
  store: TaskStore,
  taskId: string,
  exhaustion: Extract<UnrunGateHoldExhaustion, { exhausted: true }>,
): Promise<void> {
  const parked = await store
    .updateTaskAtomic(taskId, (live) => {
      if (live.status !== null && live.status !== undefined) return null;
      if (live.userPaused === true || Boolean(live.deletedAt) || live.paused === true || live.autoMerge === false) {
        return null;
      }
      return { status: "failed", error: buildContinuationHoldBudgetExhaustedError() };
    })
    .then((row) => row?.status === "failed")
    .catch(() => false);
  if (!parked) return;
  await logDiagnosticOnce(store, taskId, {
    action: `Parked as failed with the not-run blocker: the automatic re-seed recovery for gate '${exhaustion.gateId}' is spent` +
      ` (${exhaustion.struckHolderCount} abandoned continuation holders, last '${exhaustion.holderKey}') and the merge door` +
      ` would otherwise defer forever. Retry the card to re-arm the gate, or run the gate by hand.`,
    outcome: "MergeDeferredPendingPreMergeStepsExhausted",
    dedupeKey: `unrun-gate-park:${diagnosticSignature(exhaustion.gateId)}`,
  });
}
