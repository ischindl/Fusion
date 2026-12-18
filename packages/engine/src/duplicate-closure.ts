/**
 * Engine-dependent closure application for the explicit DUPLICATE: marker class (RUFU-1070 layer of
 * the former `packages/engine/src/duplicate-marker-clear.ts`, moved byte-identical except import
 * specifiers).
 *
 * FNXC:DuplicateKeepReplan 2026-12-18-16:40 (RUFU-709):
 * This module CANNOT live in @fusion/core: it imports engine-only `planLog`, `generateSyntheticRunId`,
 * and `emitBoundedRunAudit`, and its durable writes are classified in the engine's merge-orphan
 * durable-write inventory. Core must never import engine, and moving the classified writes here would
 * declassify them. The PURE contract (patch builders, predicates, refusal vocabulary) lives in
 * `@fusion/core` `duplicates/duplicate-marker-clear.ts`; this module consumes it.
 */
import {
  DUPLICATE_OF_METADATA_KEY,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  canonicalPointsBackAtTask,
  buildDuplicateClosureAdmission,
  buildDuplicateClosedTaskPatch,
  buildDuplicateClosedError,
  type DuplicateClosureRefusalCode,
  type Task,
  type TaskStore,
} from "@fusion/core";
import { planLog } from "./logger.js";
import { generateSyntheticRunId } from "./util/run-audit.js";
import { emitBoundedRunAudit } from "./util/emit-bounded-run-audit.js";

export type DuplicateClosureOutcome =
  | { applied: true; outcome: "closed" }
  | { applied: true; outcome: "withheld" }
  | { applied: false; refusal: DuplicateClosureRefusalCode };

/*
FNXC:DuplicateIntake 2026-11-25-15:38 (RUFU-1070):
THE closure, shared by both doors (triage's finalize and the self-healing sweep) so one class has one
disposition. The write is fenced by buildDuplicateClosureAdmission re-evaluated on the LIVE row inside
`updateTaskAtomic`, and one accepted write is what bounds the emission: a second pass reads the row it
just wrote, is refused `already-closed` by the predicate, and emits nothing. That is a real bound rather
than a dedupe timer, so the audit row count equals the closure count.

The withheld arm exists because a mutual marker pair must not close. It writes the SAME disposition the
class wrote before this file grew the closure (`paused: true` + `duplicate-decision-required` +
`status: null` + the FN-8356 flag metadata), because that pause has a reachable operator decision - the
detail banner's Keep/Delete, which `dismissNearDuplicate` gates on `duplicateSource === "triage-marker"`
plus that exact pause reason. Only the GUARD changes: it lands through this admitting predicate instead
of `isTaskStillInPlanningStage`, which refuses the production row shape and would return the loop.
*/
export async function applyLiveCanonicalDuplicateClosure(
  store: TaskStore,
  input: {
    task: Task;
    canonicalId: string;
    canonicalTask: Task | null | undefined;
    canonicalInactive: boolean;
    canonicalPromptText?: string | null;
    plannerColumns: readonly string[];
    agentId?: string;
    runId?: string;
  },
): Promise<DuplicateClosureOutcome> {
  const pointsBack = canonicalPointsBackAtTask({
    taskId: input.task.id,
    canonicalTask: input.canonicalTask ?? null,
    canonicalPromptText: input.canonicalPromptText,
  });
  /*
  Two questions, two answers, one predicate. `canonicalPointsBack` asks "may this card be CLOSED?" and a
  reciprocal marker answers no; the row-shape question beneath it is still asked, because the withheld arm
  has to write SOMETHING - see the withheld patch below - and writing it needs the same admission a closure
  needs. A row refused for any other reason is refused for the pause too, and says so.
  */
  const closeAdmission = buildDuplicateClosureAdmission({
    task: input.task,
    plannerColumns: input.plannerColumns,
    canonicalTask: input.canonicalTask,
    canonicalInactive: input.canonicalInactive,
    canonicalPointsBack: pointsBack,
  });
  // The withhold is the only refusal that still earns a disposition; every other one refuses outright.
  const withheld = !closeAdmission.admitted && closeAdmission.refusal === "canonical-points-back";
  if (!closeAdmission.admitted && !withheld) {
    return { applied: false, refusal: closeAdmission.refusal };
  }
  if (withheld) {
    const pauseAdmission = buildDuplicateClosureAdmission({
      task: input.task,
      plannerColumns: input.plannerColumns,
      canonicalTask: input.canonicalTask,
      canonicalInactive: input.canonicalInactive,
      canonicalPointsBack: false,
    });
    if (!pauseAdmission.admitted) return { applied: false, refusal: pauseAdmission.refusal };
  }

  const patch = withheld
    ? {
      paused: true as const,
      pausedReason: "duplicate-decision-required" as const,
      status: null,
      sourceMetadataPatch: {
        nearDuplicateOf: input.canonicalId,
        nearDuplicateScore: 1,
        duplicateSource: "triage-marker" as const,
        nearDuplicateDismissed: false as const,
      },
    }
    : buildDuplicateClosedTaskPatch({
      canonicalId: input.canonicalId,
      existingDuplicateOfIds: Array.isArray(input.task.sourceMetadata?.[DUPLICATE_OF_METADATA_KEY])
        ? (input.task.sourceMetadata?.[DUPLICATE_OF_METADATA_KEY] as readonly unknown[])
        : undefined,
    });

  const admittedLive = (live: Task | null): boolean => {
    if (!live) return false;
    const recheck = buildDuplicateClosureAdmission({
      task: live,
      plannerColumns: input.plannerColumns,
      canonicalTask: input.canonicalTask,
      canonicalInactive: input.canonicalInactive,
      // The withheld arm writes the pause, so its re-check asks the pause question, not the closure one.
      canonicalPointsBack: false,
    });
    // A live row already carrying this disposition is the idempotency arm, not a re-write.
    return recheck.admitted;
  };

  let persisted = false;
  if (typeof store.updateTaskAtomic === "function") {
    await store.updateTaskAtomic(input.task.id, (live) => {
      if (!admittedLive(live)) return null;
      persisted = true;
      return patch;
    });
  } else {
    // Compatibility adapters used by older embedded hosts do not expose the core task lock.
    const live = await Promise.resolve(store.getTask(input.task.id)).catch(() => null) ?? null;
    if (!admittedLive(live)) return { applied: false, refusal: "write-refused" };
    await store.updateTask(input.task.id, patch);
    persisted = true;
  }
  if (!persisted) return { applied: false, refusal: "write-refused" };

  const reason = withheld ? "canonical-points-back" : "explicit-marker-live-canonical";
  const historyAction = withheld
    ? "Duplicate closure withheld - canonical names this card back"
    : `Closed as duplicate of ${input.canonicalId}`;
  const historyOutcome = withheld
    ? "Both cards carry an explicit DUPLICATE: marker naming the other, so closing either would delete one half of real work. Parked for an operator decision; RUFU-566 owns the reciprocal-marker cycle."
    : buildDuplicateClosedError(input.canonicalId);
  // Deduped History line: the card is the surface an operator reads, and a marker pass that repeats
  // must not append one line per pass (RUFU-351's "explained on the card" invariant).
  await appendDuplicateClosureHistory(store, input.task.id, historyAction, historyOutcome);
  await emitDuplicateClosureAudit(store, {
    taskId: input.task.id,
    canonicalId: input.canonicalId,
    outcome: withheld ? "withheld" : "closed",
    reason,
    column: input.task.column,
    agentId: input.agentId,
    runId: input.runId,
  });
  return { applied: true, outcome: withheld ? "withheld" : "closed" };
}

/** One bounded run-audit row per accepted closure, never one per poll. */
async function emitDuplicateClosureAudit(
  store: TaskStore,
  input: {
    taskId: string;
    canonicalId: string;
    outcome: "closed" | "withheld";
    reason: string;
    column: string;
    agentId?: string;
    runId?: string;
  },
): Promise<void> {
  await emitBoundedRunAudit(store, {
    taskId: input.taskId,
    agentId: input.agentId ?? "triage",
    runId: input.runId ?? generateSyntheticRunId("duplicate-closure", input.taskId),
    domain: "database",
    mutationType: "task:duplicate-closed",
    target: input.taskId,
    metadata: {
      taskId: input.taskId,
      canonicalId: input.canonicalId,
      outcome: input.outcome,
      reason: input.reason,
      column: input.column,
    },
  });
}

/**
 * One History line per closure episode window, through the once-seam where the store exposes it.
 *
 * FNXC:DuplicateIntake 2026-11-25-17:11 (RUFU-1070, code-review P0):
 * The once-seam is `logEntryOnce(id, { action, outcome?, dedupeKey, windowMs })` — a TWO-ARGUMENT
 * object call (`packages/core/src/store.ts` `TaskStore.logEntryOnce`, impl
 * `task-store/audit-ops.ts` `logEntryOnceImpl`), and every other caller in the repo uses that shape.
 * An earlier draft of this function passed the four values POSITIONALLY, which fails silently rather
 * than loudly: the seam reads `input.action`, so a string in that slot yields `undefined`,
 * `appendTaskLogEntries` filters the entry out and answers `appendedCount: 0`, and the closure's
 * operator-facing History line never appeared on the card while every test stayed green — the local
 * fake mirrored the wrong signature and recorded the positional argument it happened to receive. The
 * `logEntry` fallback below is therefore NOT a safety net for a real store (the method always exists);
 * it survives only for duck-typed stores that omit the once-seam entirely. The window reuses the
 * shared 6 h wedge-cooldown literal rather than a copied constant, per the RUFU-318 rule, and the seam
 * type is derived from `TaskStore["logEntryOnce"]` so a restated signature can never drift again.
 */
async function appendDuplicateClosureHistory(
  store: TaskStore,
  taskId: string,
  action: string,
  outcome: string,
): Promise<void> {
  const dedupeKey = `duplicate-closed:${taskId}`;
  /*
  FNXC:DuplicateIntake 2026-11-25-19:15 (RUFU-1070, code-review P0 follow-up):
  The seam type is DERIVED from the real `TaskStore.logEntryOnce` declaration rather than restated, so
  this call site cannot drift back to the positional shape that silently appended nothing: the only
  reason the cast exists is that a duck-typed store may omit the method entirely, which is an OPTIONALITY
  question, never a signature question. Restating the signature here is what let the defect survive
  typecheck the first time.
  */
  const onceCapable = store as unknown as { logEntryOnce?: TaskStore["logEntryOnce"] };
  if (typeof onceCapable.logEntryOnce === "function") {
    await Promise.resolve(onceCapable.logEntryOnce(taskId, {
      action,
      outcome,
      dedupeKey,
      windowMs: WEDGE_RENOTIFY_COOLDOWN_MS,
    })).catch(() => {});
    return;
  }
  await Promise.resolve(store.logEntry?.(taskId, action, outcome)).catch(() => {});
}

/**
 * Loud on refusal. A marker pass that decides nothing and says nothing is precisely the defect this
 * card removes, so every non-admission names its fixed reason code on the planning log. Bounded to one
 * line per (card, reason) per process: a `paused` refusal is re-encountered by every maintenance pass,
 * and a refusal that announces itself per poll is the noise this class is being removed for. The
 * withheld pair needs no line here at all - the shared closure already wrote it on the card.
 */
const duplicateClosureRefusalAnnounced = new Set<string>();
export function logDuplicateClosureRefusal(taskId: string, canonicalId: string, refusal: DuplicateClosureRefusalCode): void {
  const key = `${taskId}:${refusal}`;
  if (duplicateClosureRefusalAnnounced.has(key)) return;
  duplicateClosureRefusalAnnounced.add(key);
  planLog.warn(`${taskId}: duplicate closure against live canonical ${canonicalId} refused (${refusal}) - no disposition written`);
}
