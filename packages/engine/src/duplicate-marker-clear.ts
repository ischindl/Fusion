/**
 * Shared contracts for disposing of an explicit DUPLICATE: marker without a real plan.
 *
 * FNXC:NearDuplicateDetection 2026-08-01-18:47:
 * Clearing a DUPLICATE marker must leave needs-replan + durable feedback +
 * nearDuplicateDismissed — never status:null. status:null is the planning-finished
 * signal the scheduler wakes on, so a prompt-less null-status card re-dispatches,
 * FS-fails, and storms (observed on FN-8704 / inactive FN-8676).
 *
 * FNXC:NearDuplicateDetection 2026-08-02-00:46:
 * Inactive/dismissed-id markers are cleared for replanning because completed and archived work is
 * historical context, never an actionable duplicate, regardless of task provenance.
 *
 * FNXC:DuplicateIntake 2026-11-25-15:05 (RUFU-1070):
 * This file now owns BOTH terminal dispositions of the explicit-marker class. A marker whose
 * canonical is INACTIVE clears and replans (`buildMarkerClearedReplanTaskPatch`, and
 * `buildMarkerExhaustedFailedTaskPatch` once that replan is wasted). A marker whose canonical is
 * ALIVE closes: `buildDuplicateClosedTaskPatch`. Before this file grew the closure, the live-canonical
 * case had no terminal disposition at all — see the admission predicate's note for why the write it
 * used (`updatePlanningStateIfStillCurrent`) could not land, and why the closure therefore gets its
 * own admission predicate here rather than a share of that one.
 */
import { DUPLICATE_OF_METADATA_KEY, WEDGE_RENOTIFY_COOLDOWN_MS } from "@fusion/core";
import type { Task, TaskStore } from "@fusion/core";
import { planLog } from "./logger.js";
import { generateSyntheticRunId } from "./util/run-audit.js";
import { emitBoundedRunAudit } from "./util/emit-bounded-run-audit.js";

/** Log action picked up by triage's needs-replan feedback scanner. */
export const TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION = "Duplicate marker cleared for re-specification";

/** Terminal park after planner re-emits the same dismissed inactive DUPLICATE. */
export const DUPLICATE_REPLAN_EXHAUSTED_PREFIX = "DUPLICATE_REPLAN_EXHAUSTED:";

export function buildInactiveDuplicateClearFeedback(canonicalId: string): string {
  return `Explicit duplicate marker targeting ${canonicalId} was cleared because that task is missing, deleted, done, or archived. Write a full PROMPT.md for this work. Do not re-emit DUPLICATE: ${canonicalId}.`;
}

export function buildKeepDuplicateClearFeedback(canonicalId: string): string {
  return `Duplicate marker for ${canonicalId} was cleared (Keep / keep-acknowledged). Write a full PROMPT.md for this work. Do not re-emit DUPLICATE: ${canonicalId}.`;
}

export function buildDuplicateReplanExhaustedError(canonicalId: string): string {
  return `${DUPLICATE_REPLAN_EXHAUSTED_PREFIX} planner re-emitted DUPLICATE: ${canonicalId} after that inactive or dismissed canonical was already cleared. Write a real plan for this card, or archive it.`;
}

const dismissedSourcePatch = (canonicalId: string, clearCount: number) => ({
  nearDuplicateOf: canonicalId,
  nearDuplicateScore: 1,
  duplicateSource: "triage-marker" as const,
  nearDuplicateDismissed: true as const,
  /** How many times we cleared a DUPLICATE marker for this card (exhaust after >= 1 prior). */
  duplicateMarkerClearCount: clearCount,
});

/** Patch applied when a marker is cleared so the card is unplanned, not "planning finished". */
export function buildMarkerClearedReplanTaskPatch(canonicalId: string, priorClearCount = 0): {
  paused: false;
  pausedReason: null;
  status: "needs-replan";
  error: null;
  sourceMetadataPatch: ReturnType<typeof dismissedSourcePatch>;
} {
  return {
    paused: false,
    pausedReason: null,
    status: "needs-replan",
    error: null,
    sourceMetadataPatch: dismissedSourcePatch(canonicalId, priorClearCount + 1),
  };
}

/**
 * After one free replan, re-emitting the same dismissed inactive DUPLICATE parks failed
 * so triage's `status === "failed"` filter stops re-admitting the card.
 */
export function buildMarkerExhaustedFailedTaskPatch(canonicalId: string, priorClearCount = 1): {
  paused: false;
  pausedReason: null;
  status: "failed";
  error: string;
  recoveryRetryCount: null;
  nextRecoveryAt: null;
  sourceMetadataPatch: ReturnType<typeof dismissedSourcePatch>;
} {
  return {
    paused: false,
    pausedReason: null,
    status: "failed",
    error: buildDuplicateReplanExhaustedError(canonicalId),
    recoveryRetryCount: null,
    nextRecoveryAt: null,
    sourceMetadataPatch: dismissedSourcePatch(canonicalId, Math.max(priorClearCount + 1, 2)),
  };
}

/*
FNXC:DuplicateIntake 2026-11-25-15:38 (RUFU-1070):
The live-canonical twin of DUPLICATE_REPLAN_EXHAUSTED:. `DUPLICATE: <id>` is a decision that has been
MADE, so a marker whose canonical is still live work closes the card. Preceding this the class had no
terminal disposition at all: triage logged a redirect and handed the card to `finalizeApprovedTask`,
whose disposition write is guarded by `isTaskStillInPlanningStage` - a predicate that measures THIS
card's own row shape as "advanced" (see buildDuplicateClosureAdmission) - so the write never landed,
`status: null` stayed in a planner lane, and the planning poll re-admitted the same marker every pass
(RUFU-722 against live canonical RUFU-697: redirect lines every ~5 minutes sustained for hours, each
consuming a planning-admission slot, until an operator deleted the card by hand).
*/
export const DUPLICATE_CLOSED_PREFIX = "DUPLICATE_CLOSED:";

/**
 * The closure sentence. It names the canonical AND the operator exit in actionable order, because
 * Retry alone re-closes the card - the marker is still in the spec, so the marker path re-decides the
 * same verdict. A sentence that read "Retry to reopen" would point at the one door that cannot work.
 */
export function buildDuplicateClosedError(canonicalId: string): string {
  /*
   * The canonical id leads the sentence, directly after the prefix, because `task.error` is what an
   * operator greps and what the card renders, and the closure is only actionable once it names WHICH
   * canonical claimed the card. It is deliberately not the whole source of truth:
   * `sourceMetadata.duplicateOfTaskIds` is the durable list (a marker may name several ids) while the
   * error text names one so the message stays readable. The override order is stated because Retry alone
   * re-derives the same verdict from the still-standing marker - a card retried without deleting the line
   * is closed again, which is otherwise indistinguishable from Retry being broken.
   */
  return `${DUPLICATE_CLOSED_PREFIX} ${canonicalId} - this card carries the explicit "DUPLICATE: ${canonicalId}" marker and that canonical is still open work, so the marker is a decision already made rather than one to ask about. To override this, delete the "DUPLICATE: ${canonicalId}" line from this card's PROMPT.md or title FIRST, then Retry - Retry alone re-closes the card.`;
}

/** Row-derived, so a card that already carries the closure needs no second disposition. */
export function isDuplicateClosedTask(task: Pick<Task, "status" | "error"> | null | undefined): boolean {
  return task?.status === "failed"
    && typeof task.error === "string"
    && task.error.startsWith(DUPLICATE_CLOSED_PREFIX);
}

/** Case-insensitive union onto the existing structured pointer; never a second pointer key. */
function unionDuplicateOfIds(existing: readonly unknown[] | undefined, canonicalId: string): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const value of [...(existing ?? []), canonicalId]) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed) continue;
    const key = trimmed.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(trimmed);
  }
  return merged;
}

/**
 * The closure patch. `paused: false` and the ABSENCE of `nearDuplicateOf` / `duplicateSource` /
 * `nearDuplicateDismissed` are the card-face half of this design: the `Needs your decision` badge
 * (TaskCard `isTriageDuplicateDecision` -> `isTriageDuplicateDecision` in core), the `duplicate-decision`
 * stall code (`stallReason.ts`, gated on `paused === true`), and the "continues normally" chip
 * (`showNearDuplicateChip`, keyed on `nearDuplicateOf`) all key off those fields, so a closure stamping
 * either would advertise a decision nobody can act on, or claim the card is running. Verified against
 * those three surfaces at HEAD rather than assumed.
 *
 * Deliberately absent: no column move (this is a status write in the card's own planner lane), and the
 * cadence counters are cleared so nothing re-arms a card `failed` has no automatic claimant for.
 */
export function buildDuplicateClosedTaskPatch(input: {
  canonicalId: string;
  existingDuplicateOfIds?: readonly unknown[];
}): {
  paused: false;
  pausedReason: null;
  status: "failed";
  error: string;
  recoveryRetryCount: null;
  nextRecoveryAt: null;
  sourceMetadataPatch: { [DUPLICATE_OF_METADATA_KEY]: string[] };
} {
  return {
    paused: false,
    pausedReason: null,
    status: "failed",
    error: buildDuplicateClosedError(input.canonicalId),
    recoveryRetryCount: null,
    nextRecoveryAt: null,
    sourceMetadataPatch: {
      [DUPLICATE_OF_METADATA_KEY]: unionDuplicateOfIds(input.existingDuplicateOfIds, input.canonicalId),
    },
  };
}

/** Fixed refusal vocabulary: every "why is this card still planned?" answer is one of these. */
export type DuplicateClosureRefusalCode =
  | "already-closed"
  | "paused"
  | "user-paused"
  | "canonical-inactive"
  | "canonical-self"
  | "canonical-points-back"
  | "not-in-planner-lane"
  | "execution-stamps-postdate-arrival"
  | "write-refused";

export type DuplicateClosureAdmission = { admitted: true } | { admitted: false; refusal: DuplicateClosureRefusalCode };

/*
FNXC:DuplicateIntake 2026-11-25-17:11 (RUFU-1070, code-review P2):
The planning-stage statuses minus the transient `planning` claim, mirroring
`REPLAN_PARK_STATUSES` in `execution/replan-target.ts` (that constant is module-private and that
predicate is this card's declared do-NOT list, so the derivation is restated here rather than widened
at its source). Both arms mean the same thing: a card deliberately parked for re-specification is the
planner's, whatever its sticky execution stamps say.
*/
const DURABLE_REPLAN_PARK_STATUSES: ReadonlySet<string> = new Set(["needs-replan", "plan-review-unavailable"]);

export type DuplicateClosureCandidateRow = Pick<Task, "id" | "column"> &
  Partial<Pick<Task, "status" | "error" | "paused" | "userPaused" | "firstExecutionAt" | "executionStartedAt" | "columnMovedAt">>;

/*
FNXC:DuplicateIntake 2026-11-25-15:38 (RUFU-1070):
The closure's OWN admission predicate. It is deliberately NOT `isTaskStillInPlanningStage` /
`hasAdvancedPastPlanning` (`execution/replan-target.ts`), for two reasons:

1. That predicate gates deletes (`deleteTaskIf`), retries, and several other lanes; widening it to make
   this one write land would move all of them, which this task's own Do-NOT list forbids.
2. It must stay STRICTER than this one in exactly one direction. Measured at HEAD on the production row
   shape (`column: "todo"`, `status: null`, `steps` non-empty, no execution stamps):
   `hasAdvancedPastPlanning` answers true through its final `(task.steps?.length ?? 0) > 0` arm, because
   on a MERGED planning column a steps-bearing null-status card is also the shape of a released card
   awaiting capacity. Correct for a delete, fatal here: the marker card IS that shape, so the shared
   predicate refuses the only disposition the class has and the loop becomes permanent.
   The mechanism is worth naming precisely, because it decides which projects see this loop. The guarded
   writer (`updatePlanningStateIfStillCurrent`) calls `isTaskStillInPlanningStage(liveTask)` with DEFAULT
   arguments, so the planner column it tests is the legacy `"triage"`; the "a planner column never counts
   as advanced" shortcut only fires on an exact column match, which a card resting in `todo` fails, and
   the step list then decides. A card resting in `triage`, or one whose spec was never parsed, is admitted
   and gets its disposition - which is why the loop is not visible on every board.

So this predicate answers the same question - "is this card still the planner's to disposition?" - from
lane membership plus live-execution evidence, never from `steps`. Strictly wider in that one direction
(materialized `steps` alone never refuse) and no wider anywhere else: every column outside the card's own
planner lanes, every pause, every self / inactive / back-pointing canonical, and every execution stamp
newer than the card's arrival in the lane all refuse.
*/
export function buildDuplicateClosureAdmission(input: {
  task: DuplicateClosureCandidateRow;
  /** The card's own workflow's planner lanes (intake + hold), resolved by the caller. */
  plannerColumns: readonly string[];
  canonicalTask: { id: string } | null | undefined;
  /** The unchanged FN-8356 classification, decided by the caller - never re-derived here. */
  canonicalInactive: boolean;
  /** True when the canonical's own marker or structured lineage names this card back (RUFU-566 cycle). */
  canonicalPointsBack?: boolean;
}): DuplicateClosureAdmission {
  const { task } = input;
  if (isDuplicateClosedTask(task)) return { admitted: false, refusal: "already-closed" };
  if (task.userPaused === true) return { admitted: false, refusal: "user-paused" };
  if (task.paused === true) return { admitted: false, refusal: "paused" };
  if (!input.canonicalTask) return { admitted: false, refusal: "canonical-inactive" };
  if (input.canonicalInactive) return { admitted: false, refusal: "canonical-inactive" };
  // A marker naming its own card is a decision about nothing; both doors screen this earlier, so it is refused here too.
  if (input.canonicalTask.id.trim().toLowerCase() === task.id.trim().toLowerCase()) {
    return { admitted: false, refusal: "canonical-self" };
  }
  if (input.canonicalPointsBack) return { admitted: false, refusal: "canonical-points-back" };
  if (!input.plannerColumns.includes(task.column)) {
    return { admitted: false, refusal: "not-in-planner-lane" };
  }
  /*
  FNXC:DuplicateIntake 2026-11-25-17:11 (RUFU-1070, code-review P2):
  A DURABLE replan-park status outranks the execution stamps, for the reason the shared predicate
  states (`hasAdvancedPastPlanning`, its `REPLAN_PARK_STATUSES` arm): `firstExecutionAt` /
  `executionStartedAt` are STICKY, while a rebinding back into a planner lane is a legitimate
  backward move, so a parked-for-replan card would otherwise read as "execution owns it" forever
  (FN-8594). Without this arm here the closure would refuse exactly that card and the invariant "a
  marker pass never ends without a disposition" would break: the card keeps `needs-replan`, discovery
  re-admits it every poll, and the refusal line is process-deduped, so the loop is silent. The set is
  mirrored from that file's derivation — the planning-stage statuses minus the TRANSIENT `planning`
  claim — and `planning` stays excluded on purpose: a planner turn in flight is owned by the FN-1312
  `finalizing` guard, not by this predicate. Mirror it in both files if a new durable park appears.
  */
  if (typeof task.status === "string" && DURABLE_REPLAN_PARK_STATUSES.has(task.status)) {
    return { admitted: true };
  }
  /*
  Execution stamps are the durable evidence that an executor claimed this card; a stamp written BEFORE
  the card arrived in the planner lane belongs to an earlier pass. Same arrival-order discriminator the
  shared predicate uses, and an unparseable arrival stamp fails closed to refuse, so this predicate can
  only ever be narrower than "close everything in a planner lane".
  */
  const newestStampMs = Math.max(
    Date.parse(task.executionStartedAt ?? "") || Number.NEGATIVE_INFINITY,
    Date.parse(task.firstExecutionAt ?? "") || Number.NEGATIVE_INFINITY,
  );
  if (Number.isFinite(newestStampMs)) {
    const arrivedAtMs = Date.parse(task.columnMovedAt ?? "");
    if (!Number.isFinite(arrivedAtMs) || newestStampMs >= arrivedAtMs) {
      return { admitted: false, refusal: "execution-stamps-postdate-arrival" };
    }
  }
  return { admitted: true };
}

/**
 * The lanes whose work belongs to the planner, for a card whose own workflow has been resolved.
 *
 * FNXC:DuplicateIntake 2026-11-25-15:38 (RUFU-1070):
 * `intake` and `hold` alone are not the set triage's discovery actually admits. Discovery also rescues a
 * card stranded on a LEGACY pre-implementation id its own workflow no longer declares (the #2515
 * population: cards left in `triage` after the default lineage dropped it), and a marker card sitting
 * there is exactly as entitled to a disposition as one in a named planner lane. A legacy id is therefore
 * included only while the workflow has not repurposed it as a forward lane - `todo` as some workflow's
 * WIP column must never read as a planner lane here.
 */
export function duplicateMarkerPlannerColumns(lanes: {
  hold: string;
  intake: string;
  wip?: string | undefined;
  review?: string | undefined;
  complete?: string | undefined;
}): string[] {
  const forward = new Set([lanes.wip, lanes.review, lanes.complete].filter((id): id is string => typeof id === "string" && id.length > 0));
  const legacyPlannerIds = ["triage", "todo"].filter((id) => !forward.has(id));
  return [...new Set([lanes.hold, lanes.intake, ...legacyPlannerIds])];
}

/*
FNXC:DuplicateIntake 2026-11-25-15:38 (RUFU-1070):
Line-scanned rather than regex-matched, and deliberately substring-blind: `DUPLICATE: FN-002` must not
match a canonical of `FN-0020`, and a prose mention ("we discussed FN-002 in triage") is not a marker.
The marker grammar is one line that, after an optional heading or list marker, reads exactly
`DUPLICATE:` + whitespace + the id, and then either ends or stops being id characters.
*/
function carriesExactDuplicateMarker(text: string, targetId: string): boolean {
  if (!text || !targetId) return false;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/^[\s#\-*>]+/, "").toUpperCase();
    if (!line.startsWith("DUPLICATE:")) continue;
    const rest = line.slice("DUPLICATE:".length).replace(/^\s+/, "");
    if (!rest.startsWith(targetId)) continue;
    const next = rest.charAt(targetId.length);
    if (next === "" || !/[A-Z0-9-]/.test(next)) return true;
  }
  return false;
}

/**
 * True when the canonical's own explicit marker or structured lineage names `taskId` back. A mutual
 * pair (A says `DUPLICATE: B`, B says `DUPLICATE: A`) is ONE change with two implementations, and
 * closing both implementations silently deletes one half of real work, so a back-pointer WITHHOLDS the
 * closure and leaves the pair to RUFU-566's cycle rule / the FN-8356 banner. A bare id mention in the
 * canonical's prose is deliberately NOT a back-pointer - only an exact `DUPLICATE:` marker, the
 * `nearDuplicateOf` flag, or structured lineage is.
 */
export function canonicalPointsBackAtTask(input: {
  taskId: string;
  canonicalTask: Pick<Task, "title"> & { sourceMetadata?: Record<string, unknown> | null } | null | undefined;
  /** The canonical's PROMPT.md text, when the caller can read it. */
  canonicalPromptText?: string | null;
}): boolean {
  const canonical = input.canonicalTask;
  if (!canonical) return false;
  const target = input.taskId.trim().toUpperCase();
  if (!target) return false;
  const metadata = canonical.sourceMetadata ?? {};
  const nearDuplicateOf = typeof metadata.nearDuplicateOf === "string" ? metadata.nearDuplicateOf.trim().toUpperCase() : "";
  if (nearDuplicateOf === target) return true;
  const lineage = metadata[DUPLICATE_OF_METADATA_KEY];
  if (Array.isArray(lineage) && lineage.some((value) => typeof value === "string" && value.trim().toUpperCase() === target)) {
    return true;
  }
  return [canonical.title ?? "", input.canonicalPromptText ?? ""].some((text) => carriesExactDuplicateMarker(text, target));
}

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
