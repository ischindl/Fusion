/*
FNXC:ReviewLaneDeliveryGaps 2026-11-27-18:40 (RUFU-1071):
Two owners for the two ways a FINISHED card stops being mergeable. Both read off the same card face and
neither had an owner before this file.

**Face A — an orphan gate row.** `selectTaskWorkflowImpl` rewrites `enabledWorkflowSteps` and deletes the
prior selection's step definitions but never touches `workflow_step_results`, so removing a gate from a
card leaves its old verdict behind as an orphan. `getTaskMergeBlocker`'s results-only row scan counted
that orphan forever, and the row outlived every lane that could clear it: FN-295 restores only rows its
sibling's remediation ARCHIVED (`remediationArchivedAt`, and it disowns rows whose gate left
`requiredPreMergeStepIds`), FN-279 rewrites only a row lacking `reviewInputFingerprint`, and RUFU-217
re-seeds only a gate still inside the required identity. Measured on RUFU-1050: a
`plan-review / failed / REVISE` row authored 2026-11-16T17:19:40Z, Plan Review removed 2026-11-17T00:53Z,
Code Review APPROVEd at 03:45:46Z, and the merge refused for 6.5 hours.

**Face B — a missing queue row.** A card moved into a review lane by a route that never ran the normal
handoff enqueue has no `merge_queue` row and no live merge session, so nobody ever attempts the merge.
`recover-completion-handoff-limbo` owns that hole and cannot reach it twice over: it requires a "Task
marked done by agent" History line (a manual move authors none) and it refuses on
`getTaskMergeBlocker(...) !== undefined`, which is exactly the sentence an orphan gate row writes. The
two faces are therefore ONE card's single stall, and the order matters: Face A's sweep is what lets Face
B's sweep admit the not-run refusal instead of being poisoned by it.

Why one module: both candidacy scans walk the identical candidate shape — an unarchived card resident in
its OWN resolved review lane — and Face B must ask Face A's question before reporting its own gap. Two
modules would resolve the same lane vocabulary and the same gate twice, and the one that resolved less
would be the one that lied.

## Rules this module may not break

- **In-place only.** No column move, no status write, no pause write, no retry-budget burn. A retired
  row and an enqueued merge both leave the card exactly where it stands (AGENTS.md lifecycle
  containment).
- **Never delete.** The repair stamps `supersededAt`, which every consumer of the row shape already
  disowns (`pre-merge-approval.ts`, `no-op-completion-marker.ts`, `merge-lane-decline.ts`, and now the
  merge door). Deletion would take the card's history with it.
- **The required half is untouched.** A row whose gate IS required, a row carrying an operator
  `bypassedBy`, and a row carrying `remediationArchivedAt` (FN-295's carrier) are protected evidence.
  This sweep refuses them by name rather than acting on them.
- **A weak identity refuses.** `not-workflow-aware`, `read-failed`, a degraded default provenance, and
  an EMPTY required set each get their own refusal code. An empty required set is not "no gates" — it is
  also the active-Fast-lane and explicit-`[]` answer — so retiring a row on that evidence would erase
  real evidence for a card whose gate list we cannot read.
- **IR membership is not the orphan test.** `plan-review` can sit in the selected IR as an
  optional-group node while being outside this card's required identity, which is exactly how RUFU-1050
  was shaped. The test is "is this gate required on this card?", answered by
  `deriveRequiredPreMergeStepIds` over the card's own selection.
*/

import {
  WEDGE_RENOTIFY_COOLDOWN_MS,
  deriveRequiredPreMergeStepIds,
  getTaskMergeBlocker,
  isPreMergeStepsNotRunRefusal,
  allowsAutoMergeProcessing,
  isTaskBlockedOnApproval,
  prefetchWorkflowSelections,
  resolvePreMergeGateForTask,
  resolveReviewColumns,
  resolveWorkflowIrForTaskWithProvenance,
  type ResolvedPreMergeGate,
  type Settings,
  type Task,
  type TaskStore,
  type WorkflowIr,
  type WorkflowSelectionCache,
  type WorkflowStepResult,
} from "@fusion/core";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import type { DatabaseMutationType } from "../util/run-audit.js";

const SWEEP_ORPHAN_GATE_ROWS = "reconcile-orphaned-pre-merge-gate-rows";
const SWEEP_REVIEW_LANE_QUEUE_GAP = "reconcile-review-lane-merge-queue-gap";

/*
FNXC:ReviewLaneDeliveryGaps 2026-11-27-18:40 (RUFU-1071, AC8):
Code-owned and stated rather than discovered. Every neighbouring owner of a review-lane hole sits at 30
minutes (`STRANDED_HOLD_CONTINUATION_MIN_AGE_MS`, `COMPLETION_HANDOFF_LIMBO_GRACE_MS`,
`WORK_ITEM_HOLD_ALERT_THRESHOLD_MS`), so this starts there. It is NOT a copy of
`COMPLETION_HANDOFF_LIMBO_RECOVERY_GRACE_MS`, which RUFU-1227 lengthened to six hours because that
sweep's own `status:"failed"` park is unrecoverable without an operator; this pair never parks, so it
can act sooner. A window shorter than one merge-pump drain would race the normal handoff enqueue and
write a queue row for a card whose merge is simply about to be attempted.
*/
export const REVIEW_LANE_DELIVERY_GAP_GRACE_MS = 30 * 60 * 1000;

/*
FNXC:ReviewLaneDeliveryGaps 2026-11-27-18:40 (RUFU-1071, AC8):
Bounded like `MAX_COMPLETION_HANDOFF_LIMBO_RECOVERIES` (3) and `MAX_STRANDED_CONTINUATION_RECLAIMS` (3).
The bound is what makes an enqueue that is repeatedly drained without ever landing distinguishable from
slow progress: without it this sweep looks like a merge pump that occasionally works, while the card
keeps its branch, worktree and file-scope lease and nothing advances.
*/
export const MAX_REVIEW_LANE_QUEUE_GAP_REENQUEUES = 3;

/** Key-level `sourceMetadata` episode key for the queue-gap bound — the RUFU-246/273/393/395 channel. */
export const REVIEW_LANE_QUEUE_GAP_EPISODE_KEY = "reviewLaneQueueGapEpisode";

/** Closed refusal vocabulary for the orphan-gate-row sweep. A new refusal needs a member and an owner. */
export const ORPHAN_GATE_ROW_REFUSAL_CODES = [
  "no-orphan-row",
  "identity-unavailable",
  "required-identity-empty",
  "lane-vocabulary-unreadable",
  "required-gate-row",
  "operator-waiver",
  "remediation-carrier",
  "signature-drift",
  "operator-held",
  "paused",
  "live-session",
] as const;
export type OrphanGateRowRefusalCode = (typeof ORPHAN_GATE_ROW_REFUSAL_CODES)[number];

/** Closed refusal vocabulary for the review-lane merge-queue-gap sweep. */
export const REVIEW_LANE_QUEUE_GAP_REFUSAL_CODES = [
  "not-aged",
  "merge-owned",
  "auto-merge-off",
  "merge-request-not-recoverable",
  "operator-held",
  "status-held",
  "awaiting-approval",
  "blocker-not-admissible",
  "enqueue-failed",
  "requeue-not-accepted",
  "lane-vocabulary-unreadable",
  "re-enqueue-exhausted",
  "identity-unavailable",
  "live-session",
  "paused",
] as const;
export type ReviewLaneQueueGapRefusalCode = (typeof REVIEW_LANE_QUEUE_GAP_REFUSAL_CODES)[number];

export type ReviewLaneDeliveryGapDeps = {
  store: TaskStore;
  settings: Settings;
  /** Engine-owned liveness triple for a card: registered session path, executing lock, or active run. */
  isSessionLive: (taskId: string) => boolean;
  /** Whether a merge lane/agent currently owns the card (`getActiveMergeTaskId` + queue lease). */
  isMergeLaneOwned: (taskId: string) => Promise<boolean>;
  /** Auto-merge consent: `allowsAutoMergeProcessing` ∧ `resolveEffectiveAutoMerge !== false`. */
  canRecoverMergeRequest: (task: Task, settings: Settings) => Promise<boolean>;
  /** The engine's merge requeue seam (`requeueForAutoMerge ?? enqueueMerge`). Absent = cannot requeue. */
  requeueForAutoMerge?: (taskId: string) => boolean | void | Promise<boolean | void>;
  now?: () => number;
};

export type ReviewLaneDeliveryGapResult = { repaired: number; refused: number };

/*
FNXC:ReviewLaneDeliveryGaps 2026-11-27-18:40 (RUFU-1071, AC6):
The `supersededAt` stamp is the ONLY patch this sweep authors on a step-result row, so the retired shape
lives in one function and one test can prove nothing else is written. `supersededReason` is a closed
enum (`"dependency-change" | "respecify"`) owned by replanning; widening it to carry a self-healing
reason would make an unrelated consumer of that field reason about this sweep.
*/
function supersededStamp(result: WorkflowStepResult, stamp: string): WorkflowStepResult {
  return { ...result, supersededAt: stamp };
}

/** A `failed`/`pending` pre-merge row that is still live evidence (not yet retired). */
function isLiveFailingPreMergeRow(result: WorkflowStepResult): boolean {
  return (result.phase ?? "pre-merge") === "pre-merge"
    && (result.status === "failed" || result.status === "pending")
    && result.supersededAt == null;
}

/** The card's OWN resolved review lanes, plus whether that vocabulary was actually read. */
async function resolveOwnReviewLanes(
  store: TaskStore,
  taskId: string,
  irCache: Map<string, WorkflowIr>,
  selectionCache: WorkflowSelectionCache,
  gate: ResolvedPreMergeGate,
): Promise<{ lanes: ReadonlySet<string>; vocabularyRead: boolean }> {
  if (gate.reviewColumns.size > 0) return { lanes: gate.reviewColumns, vocabularyRead: true };
  const resolved = await resolveWorkflowIrForTaskWithProvenance(store, taskId, irCache, selectionCache)
    .catch(() => undefined);
  // The NARROW review membership set — the same canonical form `resolveReviewColumnsForTask` resolves.
  const lanes = resolved ? new Set(resolveReviewColumns(resolved.ir)) : new Set<string>();
  /*
  An unreadable lane vocabulary is a REFUSAL with its own code, never a silent fallback: a card sitting
  in a lane this sweep cannot name is not evidence that the lane is a review lane. The literal below is
  the same reviewed default `resolveReviewColumnsForTask` documents; it is consulted only to decide
  whether to report `lane-vocabulary-unreadable` rather than to claim membership.
  */
  return { lanes, vocabularyRead: false };
}

/** The row-set signature the fenced clear re-proves before it authors anything. */
function rowSignature(results: readonly WorkflowStepResult[] | undefined): string {
  return (results ?? [])
    .map((result) => `${result.workflowStepId}:${result.status}:${result.completedAt ?? "-"}:${result.supersededAt ?? "-"}`)
    .join("|");
}

type QueueGapEpisode = { count: number; firstAt: string; lastAt: string };

/*
FNXC:ReviewLaneDeliveryGaps 2026-11-29-05:30 (RUFU-1071, code-review P2):
The ceiling needs an exit. A count read straight off `sourceMetadata` never expires, so a card that was
re-enqueued three times, sent BACK out of the review lane (a Code Review `REVISE` moves review to WIP) and
later re-handed-off would start its next residency already at the bound — refused forever as
`re-enqueue-exhausted` by an episode that describes a different delivery attempt. The bound exists to stop
one residency from oscillating with a refusing door, so its clock is one residency: an episode stamped
BEFORE the card entered the lane it is now sitting in describes a finished episode and reads as absent,
which restarts the budget at the ceiling's original value.
An unprovable residency stamp (absent or unparseable `columnMovedAt`) keeps the episode: the age window
refuses such a card at `not-aged` anyway, and a bound that expires because a stamp is missing is a bound
that can be lost rather than earned. An operator Retry writes no lane move, so the exit this adds is the
lane crossing; the retry-field reset belongs to `buildManualRetryResetPatch`, which is outside this card's
declared scope.
*/
function readQueueGapEpisode(task: Task): QueueGapEpisode | undefined {
  const raw = task.sourceMetadata?.[REVIEW_LANE_QUEUE_GAP_EPISODE_KEY] as Partial<QueueGapEpisode> | undefined;
  if (!raw || typeof raw.count !== "number" || typeof raw.lastAt !== "string") return undefined;
  const episode = { count: raw.count, firstAt: typeof raw.firstAt === "string" ? raw.firstAt : raw.lastAt, lastAt: raw.lastAt };
  const movedMs = typeof task.columnMovedAt === "string" ? Date.parse(task.columnMovedAt) : Number.NaN;
  const lastMs = Date.parse(episode.lastAt);
  if (Number.isFinite(movedMs) && Number.isFinite(lastMs) && lastMs < movedMs) return undefined;
  return episode;
}

/** Key-level patch ONLY — a whole-field write would orphan every sibling key in `sourceMetadata`. */
function queueGapEpisodePatch(count: number, firstAt: string, lastAt: string) {
  return {
    sourceMetadataPatch: {
      [REVIEW_LANE_QUEUE_GAP_EPISODE_KEY]: { count, firstAt, lastAt },
    },
  };
}

/**
 * Retire pre-merge `failed`/`pending` rows whose gate the card's own required identity no longer names,
 * by stamping `supersededAt` through the store's fenced re-read. Never deletes, never moves, never
 * touches a row whose gate is required.
 */
export async function reconcileOrphanedPreMergeGateRows(
  deps: ReviewLaneDeliveryGapDeps,
): Promise<ReviewLaneDeliveryGapResult> {
  const { store } = deps;
  const now = deps.now?.() ?? Date.now();
  const irCache = new Map<string, WorkflowIr>();
  const selectionCache: WorkflowSelectionCache = new Map();
  let repaired = 0;
  let refused = 0;

  const pageSize = 500;
  let offset = 0;
  for (;;) {
    const tasks = await store.listTasks({ slim: true, includeArchived: false, limit: pageSize, offset, excludeLog: true });
    await prefetchWorkflowSelections(store, tasks.map((entry) => entry.id), selectionCache);
    for (const paged of tasks) {
      // Page-cheap pre-filter: no live failing pre-merge row means this card is not a subject at all.
      if (!(paged.workflowStepResults ?? []).some(isLiveFailingPreMergeRow)) continue;
      // Re-read the live row: a step-result row may have been appended, re-seeded or retired since.
      const task = await store.getTask(paged.id);
      if (!task) continue;

      const failingRows = (task.workflowStepResults ?? []).filter(isLiveFailingPreMergeRow);
      if (failingRows.length === 0) {
        refused += 1;
        await reportOrphanRefusal(deps, task, "no-orphan-row", undefined, now);
        continue;
      }
      /*
      The operator's own hold and an engine pause are DIFFERENT refusals: one names a human decision the
      sweep must never reason around, the other a global stop that clears on its own. Collapsing them
      would make an audit query answer "why is this still held?" with the wrong owner.
      */
      if (task.userPaused === true) {
        refused += 1;
        await reportOrphanRefusal(deps, task, "operator-held", undefined, now);
        continue;
      }
      if (task.paused === true) {
        refused += 1;
        await reportOrphanRefusal(deps, task, "paused", undefined, now);
        continue;
      }
      if (deps.isSessionLive(task.id)) {
        refused += 1;
        await reportOrphanRefusal(deps, task, "live-session", undefined, now);
        continue;
      }

      const gate = await resolvePreMergeGateForTask(store, task.id, task.enabledWorkflowSteps, task).catch(() => undefined);
      const required = gate ? deriveRequiredPreMergeStepIds(gate) : undefined;
      /*
      A degraded default provenance is the SAME condition every merge door refuses with `merge gate
      could not resolve the task workflow`, so this sweep refuses it identically rather than retiring
      evidence against an identity it could not read. `required === undefined` is `not-workflow-aware`.
      */
      if (!gate || required === undefined || gate.resolution === "read-failed"
        || (gate.provenance === "default" && !gate.selectionAbsent)) {
        refused += 1;
        await reportOrphanRefusal(deps, task, "identity-unavailable", undefined, now);
        continue;
      }

      const { lanes, vocabularyRead } = await resolveOwnReviewLanes(store, task.id, irCache, selectionCache, gate);
      if (!vocabularyRead) {
        /*
        The lane vocabulary could not be read. The card is reported rather than silently skipped
        precisely so "why is this finished card still in review?" stays answerable, and reported rather
        than acted on because retiring evidence needs a lane this sweep can name.
        */
        refused += 1;
        await reportOrphanRefusal(deps, task, "lane-vocabulary-unreadable", undefined, now);
        continue;
      }
      if (!lanes.has(task.column)) continue;
      if (required.size === 0) {
        refused += 1;
        await reportOrphanRefusal(deps, task, "required-identity-empty", undefined, now);
        continue;
      }

      const orphanRows = failingRows.filter((row) => !required.has(row.workflowStepId));
      if (orphanRows.length === 0) {
        // Every live failing row belongs to a required gate: that is protected evidence, not a gap.
        refused += 1;
        await reportOrphanRefusal(deps, task, "required-gate-row", undefined, now);
        continue;
      }
      const retirable = orphanRows.filter((row) => row.bypassedBy == null && row.remediationArchivedAt == null);
      if (retirable.length === 0) {
        const code: OrphanGateRowRefusalCode = orphanRows.every((row) => row.bypassedBy != null)
          ? "operator-waiver"
          : "remediation-carrier";
        refused += 1;
        await reportOrphanRefusal(deps, task, code, orphanRows[0]?.workflowStepId, now);
        continue;
      }

      const stamp = new Date(now).toISOString();
      const observed = rowSignature(task.workflowStepResults);
      let authored = false;
      try {
        await store.updateTaskAtomic(task.id, (live) => {
          // Fenced re-read: any drift in the row set invalidates the retirement before it is authored.
          if (rowSignature(live.workflowStepResults) !== observed) return null;
          authored = true;
          return {
            workflowStepResults: (live.workflowStepResults ?? []).map((result) => (
              isLiveFailingPreMergeRow(result)
                && !required.has(result.workflowStepId)
                && result.bypassedBy == null
                && result.remediationArchivedAt == null
                ? supersededStamp(result, stamp)
                : result
            )),
          };
        });
      } catch {
        authored = false;
      }
      if (!authored) {
        refused += 1;
        await reportOrphanRefusal(deps, task, "signature-drift", retirable[0]?.workflowStepId, now);
        continue;
      }

      repaired += 1;
      await publishOrphanRepair(deps, task, retirable, now);
    }
    if (tasks.length < pageSize) break;
    offset += tasks.length;
  }

  return { repaired, refused };
}

/**
 * Enqueue a review-lane card that has no `merge_queue` row and no live merge session, so its finished
 * work finally gets a merge attempted. Bounded by a `sourceMetadata` episode; never a schema field.
 */
export async function reconcileReviewLaneMergeQueueGap(
  deps: ReviewLaneDeliveryGapDeps,
): Promise<ReviewLaneDeliveryGapResult> {
  const { store, settings } = deps;
  const now = deps.now?.() ?? Date.now();
  const irCache = new Map<string, WorkflowIr>();
  const selectionCache: WorkflowSelectionCache = new Map();
  let repaired = 0;
  let refused = 0;

  let queuedTaskIds: ReadonlySet<string>;
  try {
    queuedTaskIds = new Set((await store.peekMergeQueue()).map((entry) => entry.taskId));
  } catch {
    // A queue read that cannot be answered cannot prove a gap either. Say nothing, change nothing.
    return { repaired: 0, refused: 0 };
  }

  const pageSize = 500;
  let offset = 0;
  for (;;) {
    const tasks = await store.listTasks({ slim: true, includeArchived: false, limit: pageSize, offset, excludeLog: true });
    await prefetchWorkflowSelections(store, tasks.map((entry) => entry.id), selectionCache);
    for (const listed of tasks) {
      if (queuedTaskIds.has(listed.id)) continue;
      const task = await store.getTask(listed.id);
      if (!task) continue;

      const gate = await resolvePreMergeGateForTask(store, task.id, task.enabledWorkflowSteps, task).catch(() => undefined);
      const required = gate ? deriveRequiredPreMergeStepIds(gate) : undefined;
      const ageMs = ageOfReviewLaneResidency(task, now);
      const refuse = async (code: ReviewLaneQueueGapRefusalCode): Promise<void> => {
        refused += 1;
        await reportQueueGapRefusal(deps, task, code, now, ageMs);
      };

      if (!gate || required === undefined) { await refuse("identity-unavailable"); continue; }
      const { lanes, vocabularyRead } = await resolveOwnReviewLanes(store, task.id, irCache, selectionCache, gate);
      if (!vocabularyRead) { await refuse("lane-vocabulary-unreadable"); continue; }
      if (!lanes.has(task.column)) continue;

      if (task.userPaused === true) { await refuse("operator-held"); continue; }
      /*
      The approval-hold check runs BEFORE the plain `paused` check on purpose: an approval hold is also
      `paused === true`, but it carries its own reason code, and naming a distinct disposition is the
      whole point of a closed refusal vocabulary.
      */
      if (isTaskBlockedOnApproval(task)) { await refuse("awaiting-approval"); continue; }
      if (task.paused === true) { await refuse("paused"); continue; }
      if (task.status != null) { await refuse("status-held"); continue; }
      /*
      Two consent refusals, named apart because their remedies differ. `allowsAutoMergeProcessing` is the
      project's own consent (auto-merge Off with no per-task opt-in, or a manual open PR the engine must
      not touch); the injected seam additionally refuses a branch-group member whose promotion consent is
      withheld, which is a configuration the operator fixes elsewhere.
      */
      if (!allowsAutoMergeProcessing(task, settings)) { await refuse("auto-merge-off"); continue; }
      if (!(await deps.canRecoverMergeRequest(task, settings))) { await refuse("merge-request-not-recoverable"); continue; }
      if (await deps.isMergeLaneOwned(task.id)) { await refuse("merge-owned"); continue; }
      if (deps.isSessionLive(task.id)) { await refuse("live-session"); continue; }
      if (ageMs === undefined || ageMs < REVIEW_LANE_DELIVERY_GAP_GRACE_MS) { await refuse("not-aged"); continue; }

      /*
      The gap may be masked by a gate row this card's own required identity says nothing about — Face
      A's shape. Admission therefore accepts a CLEAR door AND the not-run refusal: a card whose required
      gate never ran is exactly what RUFU-276's re-seed exists to fix, and refusing it here would strand
      the merge a re-seed is about to unblock. `recoverCompletionHandoffLimbo`'s stricter admission (any
      blocker at all, plus a "Task marked done by agent" line) is deliberately NOT reused — a card
      parked by a manual lane move authors no such line.
      */
      const blocker = getTaskMergeBlocker(task, { reviewColumns: lanes, requiredPreMergeStepIds: required });
      if (blocker !== undefined && !isPreMergeStepsNotRunRefusal(blocker)) { await refuse("blocker-not-admissible"); continue; }

      const episode = readQueueGapEpisode(task);
      if ((episode?.count ?? 0) >= MAX_REVIEW_LANE_QUEUE_GAP_REENQUEUES) { await refuse("re-enqueue-exhausted"); continue; }

      try {
        // FN-5353's strict-targetTaskId-leasing contract: the queue row must exist before re-emitting.
        await store.enqueueMergeQueue(task.id);
      } catch {
        await refuse("enqueue-failed");
        continue;
      }

      const accepted = await deps.requeueForAutoMerge?.(task.id) ?? false;
      if (accepted !== true) {
        // The row is enqueued, so the pump owns it now; the episode must not grow on a rejected requeue.
        await refuse("requeue-not-accepted");
        continue;
      }

      const reEnqueueCount = (episode?.count ?? 0) + 1;
      await store.updateTask(task.id, queueGapEpisodePatch(
        reEnqueueCount,
        episode?.firstAt ?? new Date(now).toISOString(),
        new Date(now).toISOString(),
      ));
      repaired += 1;
      await publishQueueGapRepair(deps, task, now, reEnqueueCount, blocker);
    }
    if (tasks.length < pageSize) break;
    offset += tasks.length;
  }

  return { repaired, refused };
}

/*
FNXC:ReviewLaneDeliveryGaps 2026-11-27-18:40 (RUFU-1071):
How long the card has been resident in a review lane, from its own lane-move stamp. An absent or
unparseable stamp is an admission refusal (`not-aged`), not an assumed age: a card that arrived before
`columnMovedAt` was recorded is indistinguishable from one that just arrived, and `0` would be a guess
that releases a merge the handoff was about to enqueue anyway.
*/
function ageOfReviewLaneResidency(task: Task, now: number): number | undefined {
  /*
  `columnMovedAt` is the lane-move stamp. `updatedAt` is the documented fallback and it only ever ages
  the card MORE conservatively: every writer bumps it, so `now - updatedAt` is an upper bound on how long
  the card can have sat in this lane. Treating a missing stamp as age 0 would release a merge the normal
  handoff was about to enqueue, which is the race this window exists to prevent.
  */
  const movedAt = task.columnMovedAt ?? task.updatedAt;
  if (typeof movedAt !== "string") return undefined;
  const movedMs = Date.parse(movedAt);
  if (!Number.isFinite(movedMs)) return undefined;
  return now - movedMs;
}

/* ── Audit + History emission ─────────────────────────────────────────────────────────────────
FNXC:ReviewLaneDeliveryGaps 2026-11-27-18:40 (RUFU-1071, AC9):
The RUFU-318 shape: a repair emits, and a refusal emits a record naming why the repair was withheld,
each with one durable History line so the operator sees a withheld repair without opening a table (no
board surface can read run-audit). Dedupe is RUFU-318's bucket over the shared core
`WEDGE_RENOTIFY_COOLDOWN_MS` — never a copied constant — with the window's bucket INSIDE the key so
expiry is by key shape. Claim order is prune-then-check: a sweep that fires every poll must stay
bounded at 4 rows/day/card and must not grow a memo forever. State is per TaskStore (WeakMap) because
central mode must not let one project's remembered refusal swallow another project's identical one.
*/

const emittedKeysByStore = new WeakMap<TaskStore, Set<string>>();

function claimEmit(store: TaskStore, key: string, now: number): boolean {
  let seen = emittedKeysByStore.get(store);
  if (!seen) {
    seen = new Set<string>();
    emittedKeysByStore.set(store, seen);
  }
  const bucketed = `${key}:w${Math.floor(now / WEDGE_RENOTIFY_COOLDOWN_MS)}`;
  if (seen.has(bucketed)) return false;
  // Bounded growth: a long-lived engine sweeps many cards; the memo is a rate limit, not a ledger.
  if (seen.size > 5000) seen.clear();
  seen.add(bucketed);
  return true;
}

async function writeHistoryOnce(store: TaskStore, taskId: string, action: string, dedupeKey: string): Promise<void> {
  /*
  FNXC:ReviewLaneDeliveryGaps 2026-11-27-20:35 (RUFU-1071):
  This is a DELIBERATE deviation from RUFU-448's intention-then-action-then-observation ordering. That
  ordering is right for a park lift, where the withheld explanation and the withheld repair are the same
  decision and the next pass re-derives the same signature. Here it would invert the dependency: a broken
  History sink would keep finished work unmergeable forever, because a retired row and an enqueued merge
  are exactly what the next pass can NO LONGER see (the card leaves candidacy the moment the repair lands).
  So the repair runs first and the explanation follows, and the residual risk — an explanation line lost
  to a refusing sink — is covered by a card-local durable record of the same fact that does not depend on
  the sink at all: the `supersededAt` stamp on the retired row, and the `reviewLaneQueueGapEpisode` key in
  the card's own `sourceMetadata`. A sink can lose a sentence; it cannot erase the repair it describes.
  */
  try {
    if (typeof store.logEntryOnce === "function") {
      await store.logEntryOnce(taskId, { action, dedupeKey, windowMs: WEDGE_RENOTIFY_COOLDOWN_MS });
    } else {
      await store.logEntry(taskId, action);
    }
  } catch {
    // A History write cannot undo a repair, and a refused card stays visible on the board regardless.
  }
}

async function publishOrphanRepair(
  deps: ReviewLaneDeliveryGapDeps,
  task: Task,
  retired: readonly WorkflowStepResult[],
  now: number,
): Promise<void> {
  const { store } = deps;
  const gates = [...new Set(retired.map((row) => row.workflowStepId))];
  await writeHistoryOnce(
    store,
    task.id,
    `[orphaned-gate-row] Self-healing retired ${retired.length} stale pre-merge gate row(s) `
      + `(${gates.join(", ")}) that this card's workflow no longer requires. The merge door no longer `
      + `counts them; the card did not move and no row was deleted.`,
    `orphaned-gate-row:repaired:${task.id}:${gates.join(",")}`,
  );
  if (!claimEmit(store, `orphan-repaired:${task.id}:${gates.join(",")}`, now)) return;
  await emitRepair(store, SWEEP_ORPHAN_GATE_ROWS, "task:reconcile-orphaned-gate-row-repaired", task, {
    retiredGateIds: gates,
    retiredRowCount: retired.length,
    outcome: "retired",
  });
}

async function reportOrphanRefusal(
  deps: ReviewLaneDeliveryGapDeps,
  task: Task,
  code: OrphanGateRowRefusalCode,
  workflowStepId: string | undefined,
  now: number,
): Promise<void> {
  const { store } = deps;
  await writeHistoryOnce(
    store,
    task.id,
    `[orphaned-gate-row-withheld] Self-healing withheld the orphaned-gate-row repair (reason: ${code}).`,
    `orphaned-gate-row:withheld:${task.id}:${code}:${workflowStepId ?? "-"}`,
  );
  if (!claimEmit(store, `orphan-refusal:${task.id}:${code}:${workflowStepId ?? "-"}`, now)) return;
  await emitRepair(store, SWEEP_ORPHAN_GATE_ROWS, "task:reconcile-orphaned-gate-row-no-action", task, {
    ...(workflowStepId ? { workflowStepId } : {}),
    code,
    outcome: "withheld",
  });
}

async function publishQueueGapRepair(
  deps: ReviewLaneDeliveryGapDeps,
  task: Task,
  now: number,
  reEnqueueCount: number,
  blocker: string | undefined,
): Promise<void> {
  const { store } = deps;
  await writeHistoryOnce(
    store,
    task.id,
    "[review-lane-queue-gap] Self-healing placed this finished card back into the merge queue and "
      + "re-emitted auto-merge. No gate row was changed and the card did not move.",
    `review-lane-queue-gap:repaired:${task.id}`,
  );
  if (!claimEmit(store, `queue-gap-repaired:${task.id}`, now)) return;
  await emitRepair(store, SWEEP_REVIEW_LANE_QUEUE_GAP, "task:reconcile-review-lane-queue-gap-repaired", task, {
    reEnqueueCount,
    mergeBlocker: blocker === undefined
      ? "none"
      : isPreMergeStepsNotRunRefusal(blocker) ? "gate-not-run" : "other",
    outcome: "enqueued",
  });
}

async function reportQueueGapRefusal(
  deps: ReviewLaneDeliveryGapDeps,
  task: Task,
  code: ReviewLaneQueueGapRefusalCode,
  now: number,
  ageMs: number | undefined,
): Promise<void> {
  const { store } = deps;
  await writeHistoryOnce(
    store,
    task.id,
    `[review-lane-queue-gap-withheld] Self-healing withheld the merge-queue re-enqueue for this `
      + `review-lane card (reason: ${code}).`,
    `review-lane-queue-gap:withheld:${task.id}:${code}`,
  );
  if (!claimEmit(store, `queue-gap-refusal:${task.id}:${code}`, now)) return;
  await emitRepair(store, SWEEP_REVIEW_LANE_QUEUE_GAP, "task:reconcile-review-lane-queue-gap-no-action", task, {
    code,
    ...(ageMs !== undefined ? { withheldAgeMs: ageMs } : {}),
    reEnqueueCount: readQueueGapEpisode(task)?.count ?? 0,
    outcome: "withheld",
  });
}

/** Every emit is the FN-9175 bounded seam: an absent, throwing or hanging sink cannot fail a repair. */
async function emitRepair(
  store: TaskStore,
  sweep: string,
  mutationType: DatabaseMutationType,
  task: Task,
  metadata: Record<string, unknown>,
): Promise<void> {
  await emitBoundedRunAudit(store, {
    agentId: "self-healing",
    runId: `${sweep}:${task.id}`,
    taskId: task.id,
    domain: "database",
    mutationType,
    target: task.id,
    // ids/counts/fixed enums only — never blocker prose, verdict text, findings or error strings.
    metadata: { taskId: task.id, column: task.column, ...metadata },
  });
}

/** Test seam: forget per-store emit claims so a test can assert an un-deduped first emission. */
export function __resetReviewLaneDeliveryGapEmitClaimsForTests(store?: TaskStore): void {
  if (store) emittedKeysByStore.delete(store);
}
