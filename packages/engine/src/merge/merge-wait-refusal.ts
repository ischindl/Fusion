/*
FNXC:MergeWaitRefusal 2026-11-27-11:52 (CEO class fix, measured on RUFU-1038 and RUFU-670):
A merge refusal that means "someone else is writing right now" is a WAIT, and the engine already says
so — the auto-merge pump's contention arms consume no `mergeRetries` and write no `status`/`error`
(RUFU-1148: "A wait is a named wait, never a failure"). That contract held only on the pump's own
non-resolver branch. When the merge was requested through a resolver (the graph's `merge` seam always
attaches one), every contention arm early-returns with `rejectMergeResolvers(...)` and never reaches its
durable re-enqueue ladder, so the wait arrives at `routeGraphMergeFailureToRetry` as a requester
rejection — and that seam terminalized every rejection as `AUTO_MERGE_RETRY_REJECTED:` +
`status:"failed"`.

Measured on this board, one card, sixteen seconds apart: 01:45:45 History
`Merge deferred: RUFU-926 is inside its integration-landing burst … (no merge retry consumed)` and
01:46:01 History `Bounded auto-merge retry request rejected; parking task for human intervention:
integration branch claim for integration-land:root:main is held by RUFU-926` (RUFU-1038). The card sat
`failed` in review for ~10 hours behind a claim row that had already been released. RUFU-670 is the
second producer of the same shape: `Merge enqueue rejected for RUFU-670`, written when
`internalEnqueueMerge` declines because the card is already merge-active or capacity-deferred.

The RUFU-276 precedent fixed exactly this seam for ONE refusal class (the not-run gate door) by
deferring instead of parking. This module is the wait-class generalization of that arm: it recognizes
the contention/deferral spellings and lets the router keep the card status-null in its review lane,
where the periodic merge sweep admits it again. It matches on the SAME exported literals the producers
write, never on a re-typed copy of their prose — a repeated string on the matching side is drift that
orphans every parked card.

This is a leaf module: it imports nothing from the engine except the RUFU-1452 deferral producer's
shared sentence literal, so the merge classes, `project-engine`, and the retry router can all depend
on it without a cycle.
*/

import { MERGE_DEFERRED_TO_OWNER_MESSAGE_PREFIX } from "./merge-node-deferral.js";

/** Producer: `IntegrationLandClaimBusyError` (`merge/integration-land-claim.ts`). */
export const INTEGRATION_LAND_CLAIM_BUSY_MESSAGE_PREFIX = "integration branch claim for ";
/** Second half of the same sentence; the text after it is the holder's task id. */
export const INTEGRATION_LAND_CLAIM_BUSY_HOLDER_INFIX = " is held by ";

/** Producer: `WorkspaceRepoLandBusyError` (`merge/merger-ai.ts`). */
export const WORKSPACE_REPO_LAND_BUSY_HOLDER_INFIX = " land is in progress for task ";
/** Producer: `WorkspaceMergeDispatchBusyError` (`merge/workspace-merge-dispatch-lease.ts`). */
export const WORKSPACE_MERGE_DISPATCH_BUSY_MESSAGE_PREFIX = "workspace merge dispatch is in progress for task ";
/** Producer: `WorkspaceMergeDispatchSupersededError` (`merge/merger-ai.ts`). */
export const WORKSPACE_MERGE_DISPATCH_SUPERSEDED_INFIX = " merge dispatch lease was superseded before finalization for ";
/** Producer: `ProjectEngine.onMerge` — the queue declined the enqueue (already active / capacity-deferred). */
export const MERGE_ENQUEUE_REJECTED_MESSAGE_PREFIX = "Merge enqueue rejected for ";

/** The closed set of merge refusals that mean "wait", never "your merge is broken". */
export const MERGE_WAIT_REFUSAL_CLASSES = [
  "integration-land-claim-busy",
  "workspace-land-busy",
  "workspace-dispatch-busy",
  "workspace-dispatch-superseded",
  "merge-enqueue-deferred",
  "merge-deferred-to-owner",
] as const;

export type MergeWaitRefusalClass = (typeof MERGE_WAIT_REFUSAL_CLASSES)[number];

export type MergeWaitRefusal = {
  class: MergeWaitRefusalClass;
  /**
   * Whose burst or queue slot is being waited on, when the refusal names one. `null` is an honest
   * absence (the superseded and enqueue classes carry no holder), never a guess.
   */
  holderTaskId: string | null;
};

/** Sentence builder the error class uses, so the matcher and the producer cannot disagree. */
export function integrationLandClaimBusyMessage(leaseKey: string, holderTaskId: string): string {
  return `${INTEGRATION_LAND_CLAIM_BUSY_MESSAGE_PREFIX}${leaseKey}${INTEGRATION_LAND_CLAIM_BUSY_HOLDER_INFIX}${holderTaskId}`;
}

function taskIdAfter(text: string, infix: string): string | null {
  const at = text.lastIndexOf(infix);
  if (at < 0) return null;
  const tail = text.slice(at + infix.length).trim();
  return tail.length > 0 ? tail : null;
}

/**
 * Classify a merge-requester rejection as a WAIT or leave it alone.
 *
 * Both axes are consulted on purpose. The pump often rejections with the original error object, whose
 * `name` is exact; but several arms reject `new Error(errorMsg)` and drop the class, so the message
 * (built from the producer's own exported literal) is the fallback. A refusal that matches neither is
 * NOT a wait: it keeps the pre-existing GDPR-053 visible park, unchanged.
 */
export function classifyMergeWaitRefusal(
  reason: string | null | undefined,
  errorName?: string | null,
): MergeWaitRefusal | null {
  const message = typeof reason === "string" ? reason : "";
  const name = typeof errorName === "string" ? errorName : "";

  if (
    name === "IntegrationLandClaimBusyError"
    || message.startsWith(INTEGRATION_LAND_CLAIM_BUSY_MESSAGE_PREFIX)
  ) {
    return {
      class: "integration-land-claim-busy",
      holderTaskId: taskIdAfter(message, INTEGRATION_LAND_CLAIM_BUSY_HOLDER_INFIX),
    };
  }

  if (
    name === "WorkspaceRepoLandBusyError"
    || message.includes(WORKSPACE_REPO_LAND_BUSY_HOLDER_INFIX)
  ) {
    return {
      class: "workspace-land-busy",
      holderTaskId: taskIdAfter(message, WORKSPACE_REPO_LAND_BUSY_HOLDER_INFIX),
    };
  }

  if (
    name === "WorkspaceMergeDispatchBusyError"
    || message.startsWith(WORKSPACE_MERGE_DISPATCH_BUSY_MESSAGE_PREFIX)
  ) {
    return {
      class: "workspace-dispatch-busy",
      holderTaskId: taskIdAfter(message, WORKSPACE_MERGE_DISPATCH_BUSY_MESSAGE_PREFIX),
    };
  }

  if (
    name === "WorkspaceMergeDispatchSupersededError"
    || message.includes(WORKSPACE_MERGE_DISPATCH_SUPERSEDED_INFIX)
  ) {
    return { class: "workspace-dispatch-superseded", holderTaskId: null };
  }

  if (message.startsWith(MERGE_ENQUEUE_REJECTED_MESSAGE_PREFIX)) {
    const holder = message.slice(MERGE_ENQUEUE_REJECTED_MESSAGE_PREFIX.length).trim();
    return { class: "merge-enqueue-deferred", holderTaskId: holder.length > 0 ? holder : null };
  }

  // FNXC:SlaveLaneScope 2026-12-13-10:15 (RUFU-1452): the owning-node deferral names no holder —
  // the owner is the project's engine, not a task id — so holderTaskId is an honest null.
  if (
    name === "MergeDeferredToOwnerNodeError"
    || message.startsWith(MERGE_DEFERRED_TO_OWNER_MESSAGE_PREFIX)
  ) {
    return { class: "merge-deferred-to-owner", holderTaskId: null };
  }

  return null;
}
