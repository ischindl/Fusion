/*
FNXC:CodeOrganization 2026-12-02-09:35 (RUFU-1133):
Peeled from `handle-graph-failure.ts`'s overlap-wait exhaustion arm, which is the arm that OWNS this decision but
must not own its prose: the file already sat past the 2000-line hard cap before this card opened it, and the
attribution is a self-contained read-then-narrate unit with its own contract. Extraction moves behavior
byte-for-byte — the three dispositions, both sentences, and both dedupe keys are unchanged — so
`overlap-wait-rule-satisfied-release-sweep.test.ts` (which drives the real `TaskExecutor`, not this helper) is the
proof that nothing shifted.

FNXC:OverlapWaitAttribution 2026-12-02-04:20 (RUFU-1133):
Exhaustion used to publish ONE fixed sentence, and `overlap-wait-graph-routing.test.ts` pinned it, so a held card
re-published the same dead end on every pass while nobody in the loop could say WHICH conjunct of the release rule
was unmet. The measured cost is this card's census: 107 waiters on a board-wide freeze, each with one identical
History line, each naming a `done`, checkout-free, delivered predecessor that satisfies the rule — and the sentence
still said "unsatisfied".

Three dispositions, and the first is the one the census needs:
  1. a release face ANSWERS for the named predecessor → the budget-exhausted sentence is a FALSE claim about the
     wait, so it is not written at all. What is written instead names the predecessor, its column, and the true
     remaining condition: the release pass has not run yet. That is a different question (which lane is starved)
     and it needs a different answer than "wait longer".
  2. a conjunct IS unmet → the sentence names it, from `describeOverlapWaitUnmet`, which is a derivation over the
     same `overlapPredecessorRelease` / `overlapDeliveryIsSettled` authorities the door reads, so the explanation
     cannot disagree with the refusal (RUFU-1038 forbids a second delivery predicate).
  3. nothing provable (no marker, or a read that failed) → the card keeps the sentence it always had. An unproven
     attribution is not evidence about the wait and must never replace it with a guess.

Both writes ride `logDiagnosticOnce`, so the sighting is one per (card, episode) per window instead of one per
dispatch: the repeat was already listed as the defect ("the same refusal sentence repeats on it"), and RUFU-643
records the second cost — an appending `logEntry` bumps `updated_at`, which kept the idle watchdog and the
merge-quiescence clocks permanently open on a card whose only activity was announcing that it was stuck.

This helper writes NOTHING else: no status, no error, no counter, and no release write from the dispatch path.
Releasing a wait belongs to `reconcileTaskOverlapWaits`, and a second caller that clears markers from inside a
failed graph run would be a second release authority.
*/
import {
  describeOverlapWaitUnmet,
  resolveTaskCompleteColumns,
  resolveTaskWipColumns,
  type OverlapWaitUnmetConjunct,
  type TaskStore,
} from "@fusion/core";
import { diagnosticSignature, logDiagnosticOnce } from "../util/durable-diagnostic-log.js";
import type { EngineRunContext } from "../util/run-audit.js";

/** Everything the narration needs from its caller's environment, so the helper stays testable and side-effect bounded. */
export interface OverlapWaitExhaustionSinks {
  store: TaskStore;
  /** Non-throwing channel for an unreadable attribution or an unwritable notice; a diagnostic never gates its caller. */
  logWarn: (message: string) => void;
}

/**
 * Narrate one exhausted file-scope overlap wait honestly: say which release conjunct is unmet, or say that
 * none is and name the only condition that actually remains.
 *
 * @param predecessorId The card's OWN overlap marker, read fresh from its row. A `blockedBy` dependency is a
 *                      different wait with a different owner, and calling it "the predecessor" here would
 *                      narrate a dependency hold as an overlap release that has not run — a false attribution
 *                      is the defect this helper exists to remove, so an absent marker falls to disposition 3
 *                      (the original sentence) rather than to a near-miss holder.
 */
export async function logOverlapWaitExhaustion(
  sinks: OverlapWaitExhaustionSinks,
  taskId: string,
  predecessorId: string | null,
  runContext: EngineRunContext | undefined,
): Promise<void> {
  let unmet: OverlapWaitUnmetConjunct[] | null = null;
  let predecessorColumn: string | null = null;
  if (predecessorId) {
    try {
      // The lane bag is resolved for the PREDECESSOR's own workflow: a holder on a custom revision and a
      // waiter on the project default do not share a lane vocabulary (RUFU-341's frozen-waiter class).
      const [predecessor, completeColumns, wipColumns] = await Promise.all([
        sinks.store.getTask(predecessorId),
        resolveTaskCompleteColumns(sinks.store, predecessorId),
        resolveTaskWipColumns(sinks.store, predecessorId),
      ]);
      unmet = describeOverlapWaitUnmet(null, predecessor, { completeColumns, wipColumns });
      predecessorColumn = predecessor?.column ?? null;
    } catch (error) {
      unmet = null;
      sinks.logWarn(`Overlap-wait attribution unreadable for ${taskId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const onWarn = (message: string) => sinks.logWarn(`Failed overlap-wait attribution log for ${taskId}: ${message}`);
  if (predecessorId && unmet && unmet.length === 0) {
    await logDiagnosticOnce(sinks.store, taskId, {
      action: `File-scope overlap wait is spent — predecessor ${predecessorId} satisfies every release conjunct (column ${predecessorColumn}); the card stays held until its release pass runs`,
      dedupeKey: `overlap-wait-release-pending:${predecessorId}`,
      runContext,
      onWarn,
    });
    return;
  }

  const clause = predecessorId && unmet?.length
    ? ` — unmet: ${unmet.join(", ")} (predecessor ${predecessorId} in column ${predecessorColumn})`
    : "";
  await logDiagnosticOnce(sinks.store, taskId, {
    action: `File-scope overlap wait is still unsatisfied — in-place retry budget exhausted${clause}; the card stays held until its predecessor releases`,
    dedupeKey: `overlap-wait-unsatisfied:${predecessorId ?? "unattributed"}:${unmet ? diagnosticSignature(unmet.join("|")) : "unreadable"}`,
    runContext,
    onWarn,
  });
}
