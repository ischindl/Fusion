/*
FNXC:SlaveLaneScope 2026-12-13-10:15 (RUFU-1452):
The merge lane had NO slave guard at all: measured 2026-12-12 on the WH-01 PoC, a card pinned to a
slave node that reached in-review auto-merge-eligible was merged by the slave engine against the
NODE checkout (/workspace on WH-01) instead of the project owner's integration checkout — the
divergent-main class, where the merge lands on a wrong base and the durable merge record (shared
DB) claims a landing the owner's main never received.

This module is the merge lane's typed refusal for that class, following the RefusalOwnership rule:
the error's `name` and message are built from the SAME exported constants the matcher
(`merge/merge-wait-refusal.ts`) consumes, so the producer and the matcher cannot drift. The deferral
is a WAIT, never a failure: the merge lane's drain arm writes no status, no error, no mergeRetries,
and the owner engine's periodic merge sweep re-admits the card against the owner's checkout.

Leaf module: imports nothing from the engine except the ownership predicate module, so
`project-engine`, `merger-ai`, and the retry router can all depend on it without a cycle.
*/

import { canMergeLocallyOnThisNode } from "../node-task-scope.js";

/** Stable sentence prefix naming the owning-node deferral; the matcher imports THIS, never a copy. */
export const MERGE_DEFERRED_TO_OWNER_MESSAGE_PREFIX =
  "merge deferred to owning node: ";

/** Sentence builder the error class uses, so matcher and producer cannot disagree. */
export function mergeDeferredToOwnerMessage(taskId: string): string {
  return `${MERGE_DEFERRED_TO_OWNER_MESSAGE_PREFIX}${taskId} — this engine runs with an installed slave scope; only the project owner's engine merges.`;
}

/**
 * Typed merge refusal: this process must not land a merge (slave scope installed). The drain arm
 * recognizes it by `instanceof`; the graph rejection router recognizes it by `name`/message prefix
 * through `classifyMergeWaitRefusal` as the closed class `merge-deferred-to-owner`.
 */
export class MergeDeferredToOwnerNodeError extends Error {
  constructor(taskId: string) {
    super(mergeDeferredToOwnerMessage(taskId));
    this.name = "MergeDeferredToOwnerNodeError";
  }
}

/**
 * Chokepoint assert: throws `MergeDeferredToOwnerNodeError` when this engine may not merge
 * locally. Callers: `runAiMerge` and `landWorkspaceTask` heads ONLY — `finalizeProvenAutoMergeTask`
 * and the self-healing finalization lanes land zero commits and must NOT be guarded (a stale
 * checkout cannot falsely prove a foreign landing there, and guarding them could strand a card
 * whose work already landed).
 */
export function assertMergeAllowedOnThisNode(task: { id: string }): void {
  if (!canMergeLocallyOnThisNode()) {
    throw new MergeDeferredToOwnerNodeError(task.id);
  }
}