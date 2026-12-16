/**
 * reads operations.
 *
 * FNXC:StoreModularization 2026-06-25-00:00:
 * Extracted from the monolithic packages/core/src/store.ts as a pure
 * behavior-preserving refactor. Each function receives the TaskStore
 * instance as its first parameter and performs byte-identical work.
 */
import {TaskStore, storeLog} from "../store.js";
import { BOARD_SOURCE_METADATA_KEYS, isBoardFeedProjectionEnabled, resolveBoardFeedProjection } from "../postgres/board-feed.js";
import { recordReadCall } from "./read-attribution.js";
import { shouldWarnPromptParseFailure } from "./task-artifacts-ops.js";
/*
FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577):
The derived record the four sync catch sites attach when the plan cannot be parsed. One shape, one
extractor, so the merge door and every read surface quote the same fact instead of re-deriving prose.
*/
import { buildStepSyncFailureRecord } from "../tasks/step-sync-failure.js";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {existsSync} from "node:fs";
import type {Task, TaskDetail, ColumnId, ArchivedTaskEntry, TaskVerificationRequest, TaskVerificationResultSummary, TaskVerificationStatus, TaskRecommendation, TaskRecommendationListItem, TaskRecommendationListPage, Settings, TaskLogEntry} from "../types.js";
/*
FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
THE clause-3 home. A stall/clock reader in this file asks the shared predicate whether a row credits a lane;
it never hand-rolls `entry.agent === role` or `entry.lane === "heartbeat"`, because the unattributed-row
fallback that keeps a legacy log's liveness unchanged lives in that one function and nowhere else.
*/
import {agentLogRowCreditsTaskLane} from "../types.js";
import * as schema from "../postgres/schema/index.js";
// `getTableColumns` is deliberately absent: the searched board page used to project the whole row that way,
// which is the 25 MB `log` column riding along with every card (RUFU-312 step 2 — see listCurrentTasksPage).
import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import "../builtin-traits.js";
import {allowsAutoMergeProcessing} from "../merge/task-merge.js";
import {getInReviewStallReason, DEFAULT_STALE_MERGING_MIN_AGE_MS, isTransientMergeStatus, type InReviewStallContext} from "../tasks/in-review-stall.js";
import {getAgentLogFilePath, readLatestTaskLaneActivityMs} from "../agents/agent-log-file-store.js";
import {DEFAULT_IN_REVIEW_STALLED_THRESHOLD_MS, getInReviewStalledSignal, type InReviewStalledContext} from "../tasks/in-review-stalled.js";
import {getStalePausedReviewSignal, type StalePausedReviewContext} from "../tasks/stale-paused-review.js";
import {getStalePausedTodoSignal} from "../tasks/stale-paused-todo.js";
import {columnsWithFlag, resolveLifecycleColumns, resolveReviewColumns, type LifecycleColumns} from "../workflows/workflow-lifecycle-traits.js";
import {prefetchWorkflowIrs, prefetchWorkflowSelections, resolveWorkflowIrForTask, type WorkflowDefinitionReadTally, type WorkflowSelectionCache, type WorkflowSelectionReadTally} from "../workflows/workflow-ir-resolver.js";
import type {WorkflowIr} from "../workflows/workflow-ir-types.js";

import {getTaskAgeStalenessSignal, type TaskAgeStalenessThresholds} from "../tasks/task-age-staleness.js";
import {resolveTaskLifecycleColumns} from "../workflows/workflow-lifecycle-traits.js";
import {detectStalledReview, STALLED_REVIEW_WINDOW_MS} from "../tasks/stalled-review-detector.js";
/* FNXC:TaskLogProjections 2026-10-10-19:13 (RUFU-615): defensive read of the `log_recent` envelope for rows read without `log`. */
/*
FNXC:TaskLogProjections 2026-11-20-16:41 (RUFU-636):
The sufficiency decision itself. `taskLogEnvelopeProves` is the ONE answer to "can this envelope prove
what a full-History read would have answered?" — the four resolvers compute their `provablyComplete`
through it and the gate below asks it the same two scoped questions, so a badge and the gate cannot
start disagreeing about one card. The rest of these imports are the gate's own arithmetic: the horizon
rule, the four ground-truth proofs, and the per-pass row budget.
*/
import {
  horizonFromServedWindows,
  parseTaskLogRecent,
  LOG_RECENT_SUFFICIENCY_READ_ROW_CAP,
  pickSufficiencyGateRows,
  sufficiencyProves,
  TASK_LOG_ENVELOPE_SCOPE_MAX_STAMPS,
  TASK_LOG_ENVELOPE_SCOPE_WINDOW_MATCH,
  taskLogEnvelopeProves,
  taskLogHistoryReadBound,
  withholdReasonForGatedRow,
  type TaskLogRecentEnvelope,
  type TaskLogSufficiencyWithholdReason,
} from "./task-log-projections.js";
/*
FNXC:TaskLogSideTable 2026-11-01-18:22 (RUFU-312):
The read half of the log cutover. `pickTaskLogEnvelope` is what lets a projection that never transfers the
log still answer the two derived columns honestly (newest author wins between the row's own pair and the
side table's rollup), and the batch hydrator is what keeps a merged `log` for readers that own History
without turning a page of cards into a page of queries.
*/
import {
  hydrateTaskLogEntries,
  latestEntryTimestamp,
  mergeTaskLogViews,
  pickTaskLogEnvelope,
  readTaskLogEntriesBatch,
  readTaskLogRollups,
  taskLogProjectId,
} from "./task-log-entries.js";
import {computeRetrySummary} from "../tasks/retry-summary.js";
import {resolveRequiredPreMergeStepIds} from "../merge/required-pre-merge-steps.js";
// FNXC:PostMergeGateOperatorWaiver 2026-09-29-15:49 (RUFU-408): the bypass affordance must ask about the post-merge gates too.
import {resolveRequiredPostMergeGateIds} from "../merge/confirmed-merge-reconciliation.js";
import {deriveReviewBypassDecision, isOperatorPausedForOperatorEscapeHatch, resolveReviewBypassLanes, type ReviewBypassDecision, type ReviewBypassTarget} from "../merge/review-bypass-target.js";
// FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4): the Retry refusal is hydrated beside the
// waiver it mirrors, from the ONE classifier every Retry surface consults.
import {classifyApprovalDestroyingRetry, type ApprovalDestroyingRetry} from "../tasks/approval-destroying-retry.js";
import {deriveTaskStallReason, type TaskStallReason, type TaskStallReasonContext} from "../tasks/task-stall-reason.js";
// FNXC:TaskLookup404 2026-07-26-11:20: typed miss signal so API boundaries can
// answer 404 instead of 500 (see TaskNotFoundError in task-store/errors.ts).
import {TaskNotFoundError} from "../task-store/errors.js";
import { resolveArchivedLanes, resolveProjectColumnsForRoles } from "../project-lane-vocabulary.js";
import { taskProjectScope } from "../postgres/data-layer.js";
import { taskAttentionPageKey, taskQueuePageKey, type TaskAttentionPageKey, type TaskQueuePageKey } from "./task-queue-order-ops.js";
import { ATTENTION_TIER_IDLE, type AttentionTier } from "../tasks/task-attention.js";

/** Merge storage tiers while preserving primary-source authority and order. */
function mergePrimaryById<T extends { id: string }>(primary: T[], secondary: T[]): T[] {
  const byId = new Map(primary.map((entry) => [entry.id, entry]));
  for (const entry of secondary) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry);
  }
  return [...byId.values()];
}

/**
 * Latest agent-log activity that credits a TASK LANE: newest matching in-memory buffer row that is not a
 * heartbeat write, or the newest non-heartbeat row on disk, whichever is fresher.
 *
 * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
 * This is the single read that fed six stall-badge sites (`hasFreshAgentLogActivitySinceTaskUpdate` at six
 * call sites) and it used to answer from the log file's `mtimeMs`, which a heartbeat tick into the bound card's
 * log resets as surely as a real activity row. The predicate's clause 3 lives in
 * {@link agentLogRowCreditsTaskLane}: a row with no `lane` is activity exactly as before, so this change
 * removes heartbeat credit and changes nothing else. `stat` stays the cheap "does the file exist" gate and is
 * never the returned answer; the disk half parses a bounded tail and returns the ROW's own timestamp.
 *
 * Deliberately un-exposed as a public store method, per the file-surface inventory rule: the one read path
 * that needs to know whether a card's own lane was active is this helper, used only from within this file.
 */
function getLatestAgentLogActivityMs(store: TaskStore, taskId: string): number | undefined {
  let latest = Number.NEGATIVE_INFINITY;
  /*
   * Newest-first, and a heartbeat row is SKIPPED rather than terminating the scan: the newest row for this
   * card is very often the poll that just ticked, and `break`ing on it would report the heartbeat's timestamp
   * as activity — the exact defect being removed. Keep walking until a row credits a task lane.
   */
  for (let index = store.agentLogBuffer.length - 1; index >= 0; index -= 1) {
    const entry = store.agentLogBuffer[index];
    if (entry?.taskId !== taskId) continue;
    if (!agentLogRowCreditsTaskLane(entry)) continue;
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed)) {
      latest = Math.max(latest, parsed);
      break;
    }
  }

  try {
    const filePath = getAgentLogFilePath(store.taskDir(taskId));
    if (existsSync(filePath)) {
      const taskLaneActivityMs = readLatestTaskLaneActivityMs(store.taskDir(taskId));
      if (taskLaneActivityMs !== null && Number.isFinite(taskLaneActivityMs)) {
        latest = Math.max(latest, taskLaneActivityMs);
      }
    }
  } catch (error) {
    storeLog.warn("Skipping agent-log freshness check for stalled badge hydration", {
      taskId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return Number.isFinite(latest) ? latest : undefined;
}

/**
 * FNXC:WorkflowLifecycle 2026-07-05-15:40:
 * True when an in-review task has agent-log writes newer than its own row
 * update and within the stale-merging window — a merge/review agent is
 * actively streaming, so stall badges must be suppressed. Ported from main's
 * TaskStore.hasFreshAgentLogActivitySinceTaskUpdate, which the PostgreSQL
 * cutover's store split predated.
 */
/*
FNXC:WorkflowLifecycleColumns 2026-07-31-01:20 (fleet — the review lane, resolved):
`reviewColumns` is an optional RESOLVED answer; omitted, this is exactly today's behaviour.

Same defect as `detectStalledReview` and the same blast radius: this gate decides whether a streaming
merge/review agent SUPPRESSES the stall badges. Against the literal it answered `false` for every card
on a renamed board, so `executingTaskIds` stayed empty and the board showed "Stalled"/"Merge stalled"
while a merger was visibly making progress — the precise regression the FNXC note below says this
function was restored to prevent.
*/
/*
FNXC:WorkflowResolvedColumns 2026-07-31-14:05 (fleet — inline fallback arms):
DELIBERATE-LITERAL — the no-resolution fallbacks for the two lane questions in this file.

Named sets rather than inline `=== "<id>"` arms. Behaviour is identical to the guards as they stand;
the reason is that the census counts an inline comparison whether or not it sits in a fallback branch
— its `traitFallback` hint is advisory and never changes the count. So a correctly-converted guard
with an inline legacy arm stays on the backlog permanently, and the number stops distinguishing real
debt from documented degraded answers. Same shape as `LEGACY_PLANNER_LANES`.
*/
const LEGACY_REVIEW_LANES: ReadonlySet<string> = new Set(["in-review"]);
const LEGACY_ARCHIVE_LANES: ReadonlySet<string> = new Set(["archived"]);

function hasFreshAgentLogActivitySinceTaskUpdate(
  store: TaskStore,
  task: Pick<Task, "id" | "column" | "updatedAt">,
  now: number,
  reviewColumns?: ReadonlySet<string>,
): boolean {
  if (!(reviewColumns ? reviewColumns : LEGACY_REVIEW_LANES).has(task.column)) return false;
  const latestAgentLogMs = getLatestAgentLogActivityMs(store, task.id);
  if (latestAgentLogMs == null) return false;

  const updatedAtMs = Date.parse(task.updatedAt);
  if (Number.isFinite(updatedAtMs) && latestAgentLogMs <= updatedAtMs) {
    return false;
  }

  return Math.max(0, now - latestAgentLogMs) < DEFAULT_STALE_MERGING_MIN_AGE_MS;
}

/*
FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052):
Read-side merge-lane liveness for the classifier's transient-merge arm. Returns the last agent-log
activity instant for a card in a transient merge status, so the badge and the engine's stall ladder
answer the owner question from the same measured input instead of the badge staying silent on one
side while the ladder observes on the other.

Deliberately NOT merger-lane-filtered, unlike the engine's getLastMergerAgentActivityMs: this site
serves ALL stall codes, not only the merge arm, and the bounded all-lane read
(getLatestAgentLogActivityMs) is the same read hasFreshAgentLogActivitySinceTaskUpdate already uses —
forking a merger-only reader here would be a second definition of merge liveness inside core. The
45-minute merging-phase floor inside the classifier is what makes the wider lane scope safe: a row
from any lane older than the bound does not keep a transient card alive.

The read side's "pending" answer is the durable merge-queue suppression the hydration sites already
apply around these calls (mergeQueuedTaskIds / isMergeQueued), so no separate mergeLanePending field
is passed here; the engine ladder owns the in-process pending answer.
*/
function getMergeAgentLastActivityMsForStall(
  store: TaskStore,
  task: Pick<Task, "id" | "status">,
): number | null | undefined {
  if (!isTransientMergeStatus(task.status)) return undefined;
  return getLatestAgentLogActivityMs(store, task.id) ?? null;
}

import {__setTaskActivityLogLimitsForTesting} from "../task-store/comments.js";
import {countLiveTasks, readCompletedTaskPage, readTaskRow, readTaskPresenceRows, readLiveTaskRows, buildNodeScopePredicate, readTaskRowByProposalClaimId, readTaskRowsBySourceLineage, normalizeTaskListReadFields, TASK_SLIM_PROJECTION, type TaskListReadField, type TaskPresenceRow} from "./async/async-persistence.js";
import {buildTaskSearchPredicate, isLiteralOnlySearchQuery, liveSearchPredicate, searchTasksTsvector, searchTasksLike} from "./async/async-search.js";
import {
  getArchivedTask,
  listArchivedTasks as listArchivedTaskEntries,
  listArchivedTasksByCreatedOrder,
  searchArchivedTasks,
} from "../async-stores/async-archive-db.js";

/*
FNXC:WorkflowLifecycleColumns 2026-07-28-04:00 (PR #2470 review, P1):
Resolve a task's HOLD column for the stalePausedTodo badge. B1 gave
`getStalePausedTodoSignal` a `holdColumn` parameter, but both hydration sites
here omitted it — so the guard still compared against the literal "todo" and the
dashboard badge was silent for a paused card in a renamed hold column.

Fail-soft to "todo": this is read-path badge hydration, so a workflow lookup
failure must degrade to today's behavior, never break a board list. The cache is
caller-owned so a list hydration reads one IR per workflow rather than per card.
*/
async function resolveHoldColumnForTask(
  store: TaskStore,
  taskId: string,
  cache?: Map<string, WorkflowIr>,
  selectionCache?: WorkflowSelectionCache,
): Promise<string> {
  try {
    const lifecycle = resolveLifecycleColumns(await resolveWorkflowIrForTask(store, taskId, cache, selectionCache));
    return lifecycle?.hold ?? "todo";
  } catch {
    return "todo";
  }
}

/*
FNXC:WorkflowLifecycleColumns 2026-07-29-15:20:
The REVIEW half of the same threading `resolveHoldColumnForTask` does for hold.

B1 gave `getStalePausedTodoSignal` a `holdColumn` parameter and PR #2470's review
caught that both hydration sites here omitted it — a correct guard comparing against
the literal, so the badge was silent on a renamed board. That P1 was fixed for hold and
NOT for its sibling role: `getStalePausedReviewSignal` and `getInReviewStalledSignal`
both take `reviewColumn`, and all six call sites in this file left it defaulted to
"in-review". Same defect, same file, one role over.

Fail-soft to "in-review" for the same reason as the hold helper: this is read-path badge
hydration, so a workflow lookup failure must degrade to today's behavior rather than
break a board list. Cache is caller-owned so a list pass reads one IR per workflow.
*/
/*
FNXC:WorkflowResolvedColumns 2026-07-30-22:20 (ONE lane answer for all three stall signals):
The three signals decorating a row — `inReviewStall`, `inReviewStalled`, `stalePausedReview` — each
took their own lane input and DISAGREED: two took a singular `reviewColumn`
(`resolveLifecycleColumns().review`, the FIRST column per role) and the third had no seam at all and
used the literal. So one row could be judged in-review by one signal and not by another, and a board
with a separate merge lane beside its human-review lane had a second review column matching none.

`resolveReviewColumns` is the union of the three review roles. The legacy id stays unioned so a board
mid-rename is never skipped, and all ten call sites now read from THIS answer.
*/
async function resolveReviewColumnsForTask(
  store: TaskStore,
  taskId: string,
  cache?: Map<string, WorkflowIr>,
  selectionCache?: WorkflowSelectionCache,
  definitionReadTally?: WorkflowDefinitionReadTally,
): Promise<ReadonlySet<string>> {
  const columns = new Set<string>(["in-review"]);
  try {
    const ir = await resolveWorkflowIrForTask(store, taskId, cache, selectionCache, definitionReadTally);
    if (ir) for (const id of resolveReviewColumns(ir)) columns.add(id);
  } catch { /* degraded: the legacy id above still answers */ }
  return columns;
}

/*
FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217, AC4 — blocker-input parity):
Per-row gate resolution for the `inReviewStall` badge, mirroring the stall-reason wrapper above.
Before this, every `getInReviewStallReason` site withheld `requiredPreMergeStepIds` while the merge
door, the queue, and `deriveTaskStallReason` forwarded them — so the badge showed the legacy
results-only blocker while the card's own refusal named the gate, the exact one-row-two-answers
split this file's sibling notes (WorkflowLifecycleColumns 2026-07-30-20:50) treat as worse than
legacy. Fail-soft exactly like the stall wrapper: no gate answer keeps results-only semantics.
The IR struct is already warm per pass — every row pays `resolveReviewColumnsForTask` — so this is
one pure `resolveRequiredPreMergeStepIds` build, not an extra read.
*/
async function resolveStallGateIdsForTask(
  store: TaskStore,
  task: Pick<Task, "id" | "enabledWorkflowSteps" | "executionMode">,
  cache?: Map<string, WorkflowIr>,
  selectionCache?: WorkflowSelectionCache,
): Promise<ReadonlySet<string> | undefined> {
  try {
    const ir = await resolveWorkflowIrForTask(store, task.id, cache, selectionCache);
    return ir ? resolveRequiredPreMergeStepIds(ir, task.enabledWorkflowSteps, task) : undefined;
  } catch {
    /* No gate answer: the stall probe keeps the legacy results-only semantics. */
    return undefined;
  }
}

/*
FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174):
Per-row wiring for the canonical stall/hold reason, shared by ALL FOUR hydration sites so the
same card cannot answer differently on the board, in detail, on the incremental stream, or in
search. The sites already own the inputs the derivation needs (per-pass IR cache, resolved
review lanes, settings, merge-queue set); this wrapper adds only the two things the sites do
not have: the resolved required-gate ids and a dependency-reference resolver.

The resolver is deliberately LOCK-FREE. `store.getTask` takes the target's per-task advisory
lock — reachable from `getTaskImpl`, which already holds THIS task's lock, so a lock-order
inversion between two mutually-referencing cards could deadlock the two reads. The engine's
completion wrapper tolerates that because it runs outside any task lock; a read-path twin does
not. So references resolve through plain indexed reads: `readTaskRow` (live row), then
`getArchivedTask` (cold-storage snapshot, whose `column` is the literal `"archived"`), then
null. Cost contract: rows covered by the caller's own pass answer from `localColumnByTaskId`
with zero reads (a board feed usually carries blockers and blocked cards together); only a
reference outside the pass pays one indexed read; and because `deriveTaskStallReason` invokes
the resolver ONLY from the dependency branch, cards that are suppressed, terminal, or judged
in the review lane never trigger one.

Satisfaction lanes are populated INSIDE the resolver, keyed by the dependency's own id, before
it returns: `getTaskCompletionBlocker` awaits `resolveTask` immediately before each satisfaction
check, so an entry written during resolution is always visible to the check for that id — the
same lazy substitution the engine performs with a prefetch. An unresolvable workflow leaves the
dep un-mapped, which keeps the documented legacy literals.
*/
async function hydrateTaskStallReason(
  store: TaskStore,
  task: Task,
  options: {
    now: number;
    settings: Settings;
    suppressed: boolean;
    /*
    FNXC:MergeWindowPhase 2026-12-09-17:58 (RUFU-1392): merge-queue membership, threaded separately
    from `suppressed` so the derivation can lift suppression ONLY for the merge-window phase family.
    */
    mergeQueued: boolean;
    reviewColumns: ReadonlySet<string>;
    lifecycle: LifecycleColumns | undefined;
    irCache: Map<string, WorkflowIr>;
    /*
    FNXC:WorkflowScheduling 2026-09-06 (merge origin/main dd808ed2c6):
    Upstream's selection-batch ratchet (`list-tasks-selection-batching.pg.test.ts`) tolerates ZERO
    singular `getTaskWorkflowSelectionAsync` reads per list pass. The RUFU-174 stall derivation and
    the RUFU-179 bypass derivation resolve the task's own IR, so each hydration pass threads its
    prefetched selection cache here — otherwise the local hydrators reintroduce per-row singles and
    the board pays one selection read per card again.
    */
    selectionCache?: WorkflowSelectionCache;
    localColumnByTaskId: ReadonlyMap<string, string>;
  },
): Promise<TaskStallReason | undefined> {
  /*
  FNXC:MergeWindowPhase 2026-12-09-17:58 (RUFU-1392):
  This gate used to `return undefined` on `options.suppressed` before the derivation ran, which threw
  the answer away even when the answer WAS the merge-window phase (a streaming merge agent writes the
  fresh-log rows that set this flag, and merge-queue membership sets the other half). The narrowing
  now lives in the ONE authority — `deriveTaskStallReason`'s suppressed arm — so this hydration stops
  pre-empting it. `suppressed` stays authoritative for every pre-existing code: the derivation's arm
  returns the phase or `undefined`, never another answer, while suppressed.
  */
  const layer = store.asyncLayer!;
  const satisfactionColumnsByTaskId = new Map<string, { terminal: ReadonlySet<string>; review: ReadonlySet<string> }>();
  const resolveSatisfactionLanes = async (depId: string): Promise<void> => {
    try {
      const ir = await resolveWorkflowIrForTask(store, depId, options.irCache, options.selectionCache);
      if (!ir) return;
      const lanes = resolveLifecycleColumns(ir);
      /*
      FNXC:TaskArchivingRemoved 2026-09-06 (merge origin/main dd808ed2c6, FN-295):
      Upstream removed the `archived` lifecycle trait, so satisfaction is judged on the complete lane
      alone — mirroring the engine twin `resolveDependencySatisfactionColumns` (scheduler.ts) which
      after FN-295 maps terminal to `columnsWithFlag(ir, "complete")` only. Cold-storage entries still
      resolve to the literal "archived" column below; they are simply no longer a terminal lane.
      */
      const terminal = new Set([lanes?.complete].filter((c): c is string => Boolean(c)));
      const review = new Set(resolveReviewColumns(ir));
      // Engine-side twin skips an IR offering neither role, so the dep keeps the legacy literals.
      if (terminal.size === 0 && review.size === 0) return;
      satisfactionColumnsByTaskId.set(depId, { terminal, review });
    } catch {
      /* Unresolvable dependency workflow: omission is the legacy-literal path, not an error. */
    }
  };
  const resolveDependency = async (depId: string): Promise<Pick<Task, "id" | "column"> | null> => {
    const local = options.localColumnByTaskId.get(depId);
    if (local !== undefined) {
      await resolveSatisfactionLanes(depId);
      return { id: depId, column: local };
    }
    try {
      const row = await readTaskRow(layer, depId);
      if (row) {
        await resolveSatisfactionLanes(depId);
        return { id: depId, column: String(row.column) };
      }
      const entry = await getArchivedTask(layer.db, depId, layer.projectId);
      if (entry) return { id: depId, column: entry.column };
      return null;
    } catch (err) {
      storeLog.warn(`[task-stall] dependency reference ${depId} unresolvable for ${task.id}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };
  let requiredPreMergeStepIds: ReadonlySet<string> | undefined;
  /*
  FNXC:PlanningAdmissionStall 2026-09-25-17:48 (RUFU-273):
  The planning lane is the union of the `intake` and `hold` trait columns. FN-302 merged intake into
  the hold column, so a card can stand in a column that answers BOTH, and a merged column can answer
  neither while its sibling does — hence the union rather than one flag. It is resolved from the SAME
  already-cached IR as the required-gate ids above, so naming a planning stall costs no additional
  workflow read, and the list pass still performs zero singular selection reads per row.

  An unresolvable IR leaves this `undefined`, and the derivation stays silent: `todo`/`triage` literals
  are deliberately NOT a fallback here, because stamping "planning is waiting" on a card whose workflow
  has no resolvable planning lane is the lie the fail-open contract forbids.
  */
  let planningColumns: ReadonlySet<string> | undefined;
  try {
    // Cache-shared with the site's review-lane resolution, so this is a struct build, not a read.
    const ir = await resolveWorkflowIrForTask(store, task.id, options.irCache, options.selectionCache);
    if (ir) {
      requiredPreMergeStepIds = resolveRequiredPreMergeStepIds(ir, task.enabledWorkflowSteps, task);
      const lanes = new Set([...columnsWithFlag(ir, "intake"), ...columnsWithFlag(ir, "hold")]);
      if (lanes.size > 0) planningColumns = lanes;
    }
  } catch {
    /* No gate answer: the merge probe keeps the legacy results-only semantics. */
  }
  return deriveTaskStallReason(task, {
    now: options.now,
    reviewColumns: options.reviewColumns,
    lifecycleColumns: options.lifecycle,
    requiredPreMergeStepIds,
    autoMergeAllowed: allowsAutoMergeProcessing(task, options.settings),
    planningColumns,
    suppressed: options.suppressed,
    /*
    FNXC:MergeWindowPhase 2026-12-09-17:58 (RUFU-1392): thread the queue membership the call sites
    already computed, so a queued card in a review lane can name its merge-window phase while every
    other answer stays suppressed exactly as RUFU-174 required.
    */
    mergeQueued: options.mergeQueued,
    resolveDependency,
    satisfactionColumnsByTaskId,
  } satisfies TaskStallReasonContext);
}

/*
FNXC:ReviewLaneBypass 2026-09-03-13:15 (RUFU-179):
Per-row wiring for the bypass CAPABILITY, shared by all four hydration sites so the board, the
detail modal, the incremental stream, and search all answer with exactly what the store's
`bypassFailedPreMergeReviewStep` would accept today — one `deriveReviewBypassTarget` call with the
store's own lane rule (`resolveReviewBypassLanes`, NOT the diagnostic `resolveReviewColumnsForTask`
union that always includes the legacy `"in-review"` id) and the store's own required-gate set.

Deliberate asymmetry with the sibling stall signals above: this one is NEVER suppressed on
merge-queue membership or fresh agent-log activity. A diagnostic must stop shouting while a merger
is streaming logs; an escape hatch must stay reachable on exactly the wedged card it exists for.

Cost: the IR struct is already warm per pass — every row pays `resolveReviewColumnsForTask` for the
stall badges — so the only new work is one pure `resolveRequiredPreMergeStepIds` pass, gated to
rows that are not operator-held and whose column is actually in a bypass lane. Fail-soft on
IR-resolution throw: the affordance disappears, the board never fails to render.
*/
async function resolveReviewBypassForTask(
  store: TaskStore,
  task: Task,
  irCache: Map<string, WorkflowIr>,
  selectionCache?: WorkflowSelectionCache,
): Promise<ReviewBypassDecision> {
  /*
  FNXC:ReviewLaneBypass 2026-09-10-23:19 (RUFU-218):
  The OPERATOR-HOLD early return: a hand-placed hold suppresses the capability, while an
  engine-originated park (`paused` with `userPaused` unset) no longer does. Reading the bare `paused`
  flag here hid the menu item on exactly the card whose stall diagnostic names this escape hatch, and
  the store then refused it with `task is paused` — the same false answer from both sides of the
  offer==accept invariant this helper exists to keep. The predicate is shared with the store's own
  refusal so the two cannot drift; reasoning at `merge/review-bypass-target.ts`. Still needs no IR, so
  it answers most of a board before the first workflow read.
  */
  if (isOperatorPausedForOperatorEscapeHatch(task)) {
    return { kind: "declined", decline: { reason: "operator-task-hold" } };
  }
  let ir: WorkflowIr | undefined;
  try {
    ir = await resolveWorkflowIrForTask(store, task.id, irCache, selectionCache);
  } catch {
    /*
    FNXC:ReviewBypassDecline 2026-11-17-17:40 (RUFU-583, folded from RUFU-243):
    THE ARM THAT USED TO LAUNDER A BROKEN WORKFLOW READ INTO "NO GATE IS REFUSING". This `catch`
    returned the same `undefined` as a card whose gates had all passed, so the one cause an operator
    could not act on — a workflow definition that cannot be read — was told to them as "nothing to
    bypass". The class is named here rather than in the derivation because only this seam has an IR to
    fail on (the derivation is pure and I/O-free per its module note), and it is recorded at this seam
    through the store's own diagnostic channel: ids only, never the thrown sentence, and never a
    card-write from a read path.
    */
    storeLog.warn("[review-bypass] workflow IR unreadable; bypass decline recorded as workflow-ir-unreadable", {
      taskId: task.id,
      column: task.column,
    });
    return { kind: "declined", decline: { reason: "workflow-ir-unreadable" } };
  }
  const lanes = resolveReviewBypassLanes(ir);
  if (!lanes.includes(task.column)) {
    return { kind: "declined", decline: { reason: "not-in-review-lane" } };
  }
  const requiredStepIds = ir
    ? resolveRequiredPreMergeStepIds(ir, task.enabledWorkflowSteps, task)
    : new Set<string>();
  /*
  FNXC:PostMergeGateOperatorWaiver 2026-09-29-15:49 (RUFU-408):
  The required POST-merge set is passed so the affordance matches the store on the gate that holds a
  LANDED card out of `done` — the RUFU-179 invariant (UI eligibility == store acceptance) is only real
  if both sides ask about the same gates. Cost is one more pure pass over the already-resolved IR, on
  rows that are neither operator-held nor outside a bypass lane.
  */
  const requiredPostMergeStepIds = ir ? new Set(resolveRequiredPostMergeGateIds(task, ir)) : new Set<string>();
  return deriveReviewBypassDecision(task, requiredStepIds, new Set(lanes), requiredPostMergeStepIds);
}

/*
FNXC:ReviewBypassDecline 2026-11-17-17:40 (RUFU-583, folded from RUFU-243):
THE ONE PLACE BOTH HALVES OF THE ANSWER GET ATTACHED, so a hydration site cannot ship the capability
and forget the explanation. `reviewBypass` keeps the exact value it always shipped — the declined arm
assigns `undefined` the same way the old `undefined` return did, so an offered-vs-refused card carries
the same payload on the wire apart from the new key, which appears only on a refusal.
*/
function applyReviewBypassDecision(task: Task, decision: ReviewBypassDecision): ReviewBypassTarget | undefined {
  if (decision.kind === "offered") {
    task.reviewBypass = decision.target;
    task.reviewBypassDecline = undefined;
    return decision.target;
  }
  task.reviewBypass = undefined;
  task.reviewBypassDecline = decision.decline;
  return undefined;
}

/*
FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4, RUFU-472 / RUFU-474):
THE REFUSAL MIRROR OF THE WAIVER, HYDRATED FROM THE SAME CLASSIFIER THE RETRY SURFACES ASK.

The refusal's second premise is "a waiver is currently offered for this card", which is exactly what
`resolveReviewBypassForTask` above just computed. So the cheap gate is that answer itself: no waiver offered
means Retry is a legitimate remedy and this field is undefined — the common case pays no IR read at all. Only
a card already standing in front of the waiver door pays the one extra pure pass, and its IR is warm in the
same pass cache.

The client must not re-derive this. A board-side guess at "would Retry destroy the approval?" is the second
copy of a policy that RUFU-179 exists to prevent, and it drifts on any custom board the server can read and
the browser cannot.
*/
async function resolveRetryRefusalForTask(
  store: TaskStore,
  task: Task,
  reviewBypass: ReviewBypassTarget | undefined,
  irCache: Map<string, WorkflowIr>,
  selectionCache?: WorkflowSelectionCache,
): Promise<ApprovalDestroyingRetry | undefined> {
  if (!reviewBypass) return undefined;
  try {
    const ir = await resolveWorkflowIrForTask(store, task.id, irCache, selectionCache);
    const classification = classifyApprovalDestroyingRetry({ task, ir });
    return classification.kind === "approval-destroying" ? classification.refusal : undefined;
  } catch {
    return undefined;
  }
}

/**
 * FNXC:TaskRecommendations 2026-08-13-22:23:
 * Claim replay is a one-row indexed lookup and intentionally skips cold storage: archive
 * snapshots have no proposalClaimId. It also skips board-derived signal hydration because replay needs only persisted data.
 */
export async function findTaskByProposalClaimIdImpl(store: TaskStore, proposalClaimId: string, options?: { includeDeleted?: boolean }): Promise<Task | null> {
  if (proposalClaimId.trim().length === 0) return null;
  const row = await readTaskRowByProposalClaimId(store.asyncLayer!, proposalClaimId, options);
  return row ? store.rowToTask(store.pgRowToTaskRow(row)) : null;
}

export async function listTasksBySourceLineageImpl(store: TaskStore, input: { sourceAgentId?: string | null; sourceParentTaskId?: string | null }): Promise<Task[]> {
  const rows = await readTaskRowsBySourceLineage(store.asyncLayer!, input);
  return rows.map((row) => store.rowToTask(store.pgRowToTaskRow(row)));
}

/*
FNXC:ReservationFreshRead 2026-12-02-10:18 (RUFU-1296 diagnosis):
The scheduler's capacity-reservation leg re-reads the live card to catch a mid-pass change of column,
pause or status. Until now it did that through `getTask` — the heaviest read in the store — and paid for
hydrations it never consumes: `withTaskLock` (a per-task advisory lock that queues behind every writer of
that card), the whole History (`hydrateTaskLogEntries`: legacy array UNION the side table), `getSettingsFast`,
the merge queue, the card's workflow IR + selection, and four stall signals. Six round trips and a lock for
six persisted columns the caller actually reads (`column`, `paused`, `userPaused`, `status`,
`overlapBlockedBy`, `assignedAgentId`, `checkedOutBy`). Measured on the live board 2026-12-02 that single
`slot:fresh-read` sampled at 10 175 ms and 23 037 ms against the "~1 ms" its own call-site comment claims,
and it is what truncates the hold-release sweep at one evaluated card per pass (`SWEEP_BUDGET_MS` is 10 000).

This is the same shape `getTaskPresence` already exists for (RUFU-455: "One round trip, no lock, no
hydration"). Unlike `getTask`: it returns `null` rather than throwing `TaskNotFoundError` for a missing or
soft-deleted id, because the caller's `!freshTask` arm already treats absence as a stale snapshot to refuse,
and the previous call site had no `catch` — a card soft-deleted mid-pass threw out of the reservation.

Returns the row only. `log`, `inReviewStall`, `dependenciesSatisfied` and every other derived detail field
are NOT present, so this is for a caller that needs persisted columns and nothing else. A caller that
renders the card, plans it, reviews it or merges it must keep using `getTask`.
*/
export async function getTaskRowImpl(store: TaskStore, id: string): Promise<Task | null> {
  const layer = store.asyncLayer!;
  const pgRow = await readTaskRow(layer, id, { includeDeleted: false });
  if (!pgRow) return null;
  return store.rowToTask(store.pgRowToTaskRow(pgRow));
}

export async function getTaskImpl(store: TaskStore, id: string, options?: { activityLogLimit?: number; includeDeleted?: boolean }): Promise<TaskDetail> {
    return store.withTaskLock(id, async () => {
      // FNXC:RuntimePersistenceAsync 2026-06-24-10:50:
      // Backend-mode getTask: read the task row via async helper, convert to
      // Task via pgRowToTaskRow + rowToTask, and hydrate derived fields.
            const layer = store.asyncLayer!;
      const pgRow = await readTaskRow(layer, id, {
        includeDeleted: options?.includeDeleted,
      });
      if (!pgRow) {
        /*
        FNXC:PostgresArchiveReads 2026-07-14-17:09 (re-adopted by RUFU-564):
        Archive is cold storage, not deletion from the public read model. Task detail falls back to the
        project-scoped archive snapshot so an archived card stays inspectable after its live row is gone.
        This line had dropped the arm and let the 404 below answer for a cold card, which is what made an
        archived card unreadable through the detail route while `includeArchived` list and search still
        composed it — the pair disagreed about the same card.

        FNXC:TaskLookup404 2026-07-26-11:20:
        Backend/Postgres miss with no archive snapshot either. Throw the typed TaskNotFoundError (message
        kept byte-identical to the legacy `Task ${id} not found` string) so route catches can map it to 404.
        Nothing on this path sets an errno `code`, so the routes' legacy ENOENT check never fired and every
        unknown task id 500'd. Historical snapshots that belong to no archive table row stay internal
        migration/forensic records and cannot resurrect a deleted card through getTask.
        */
        const archived = await getArchivedTask(layer.db, id, layer.projectId);
        if (!archived) {
          throw new TaskNotFoundError(id);
        }
        const archivedTask = store.archiveEntryToTask(archived, false);
        return {
          ...archivedTask,
          prompt: archived.prompt ?? store.generatePromptFromArchiveEntry(archived),
        };
      }
      const task = store.rowToTask(store.pgRowToTaskRow(pgRow));
      /*
      FNXC:TaskLogSideTable 2026-11-01-18:20 (RUFU-312):
      The detail read is the one read that OWNS the whole History: the task-detail modal, the CLI's
      `fn task show`, the planner-chat context and every engine consumer that parses a log line all reach
      History through this seam. `log` therefore stays the merged view (legacy prefix ∪ side table) here and
      on the mirror, while the BOARD feed stops transferring it at all (Step 2) — the split the cutover is
      about. The merged array keeps the same retention cap and the same newest-N trimming the legacy array
      had, so a reader sees the same entries in the same order it saw before the side table existed.
      */
      task.log = await hydrateTaskLogEntries({
        client: layer.db,
        projectId: taskLogProjectId(layer),
        taskId: id,
        legacyLog: task.log ?? [],
      });
      const now = Date.now();
      const settings = await store.getSettingsFast();
      /*
      FNXC:TasksListReadScope 2026-11-20-06:45 (RUFU-585):
      Every merge-queue read in this file now names the ids it is about to ask about. This is the
      single-task detail read, so the answer it can use is one id wide, and it no longer pulls the
      whole cluster's queue to decide it. The shared rule and the measured before-shape
      (Seq Scan, 900 rows, 99 percent belonging to other projects, once per pass) are on
      `getMergeQueuedTaskIdsAsyncImpl` in `task-id-integrity.ts`.
      */
      const mergeQueuedTaskIds = await store.getMergeQueuedTaskIdsAsync([id]);
      /*
      FNXC:WorkflowLifecycle 2026-07-05-15:40:
      In-review merge/review agents stream progress to agent-log JSONL without
      necessarily mutating the task row. Treat fresh agent-log writes as active
      ownership for stall-badge hydration so the board does not show
      Stalled/Merge stalled while a merger is visibly making progress. Restores
      main's FNXC:WorkflowLifecycle 2026-07-01-23:27 behavior, which the
      PostgreSQL cutover's store split predated.
      */
      /* FNXC:WorkflowLifecycleColumns 2026-07-31-01:20 (fleet): hoisted ABOVE the fresh-activity gate
         so that gate can resolve too — it is now the FIRST signal, and the note below is the rule. */
      // FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174): one IR cache for this detail read — review
      // lanes, the stall derivation's required-gate ids, and any dependency-satisfaction lanes all
      // share it, so the card's workflow is read once no matter how many signals want it.
      // FNXC:TaskReadsThreading 2026-09-06 (merge origin/main dd808ed2c6): the same single-pass rule
      // now covers the workflow-SELECTION cache — upstream's resolver signature takes a 4th cache
      // argument and `reads-selection-cache-threading.test.ts` ratchets that every >2-arg call sites
      // threads it, so the detail path pairs detailIrCache with its own selection cache.
      const detailIrCache = new Map<string, WorkflowIr>();
      const detailSelectionCache = new Map<string, import("../workflows/workflow-ir-resolver.js").WorkflowSelection | undefined>();
      const reviewColumnsForTask: InReviewStallContext["reviewColumns"] = await resolveReviewColumnsForTask(store, task.id, detailIrCache, detailSelectionCache);
      const hasFreshAgentLogActivity = hasFreshAgentLogActivitySinceTaskUpdate(store, task, now, reviewColumnsForTask);
      const executingTaskIds = hasFreshAgentLogActivity ? new Set<string>([task.id]) : undefined;
      /*
      FNXC:WorkflowLifecycleColumns 2026-07-30-20:50:
      RESOLVED BEFORE THE FIRST SIGNAL, because two adjacent signals must not disagree.

      This resolve sat BELOW the `getInReviewStallReason` call, so that one call could not pass
      `reviewColumns` and silently kept the legacy single-lane fallback — while
      `getInReviewStalledSignal` three lines down received the resolved SET. On a board declaring a
      separate merge lane beside its human-review lane, `inReviewStall` would read the first review
      column only and `inReviewStalled` would read both, so the same card is "in review" for one
      signal and not the other. Two signals disagreeing is worse than both being legacy, and it is
      invisible on every builtin board because there the set has exactly one element.

      Measured before fixing: of the four `getInReviewStallReason` call sites in this file
      (227/390/599/729) this was the ONLY one not passing the lanes — the other three already did.
      */
      /*
      Typed against the exported context interfaces on purpose: `unwired-lane-parameter-guard` keys an
      interface member to its OWNER symbol and only counts a mention from a file that also names that
      owner (unwired-lane-parameter.mjs:175). Passing the property inline — as this file did — reads as
      UNWIRED even when every call site supplies it, which is how two of the three declarations landed
      on that ratchet while genuinely wired. Naming the types is the smaller fix than appending to a
      list the guard says may only ever shorten.
      */
      task.inReviewStall = mergeQueuedTaskIds.has(task.id)
        ? undefined
        : getInReviewStallReason(task, {
          now,
          executingTaskIds,
          reviewColumns: reviewColumnsForTask,
          requiredPreMergeStepIds: await resolveStallGateIdsForTask(store, task, detailIrCache, detailSelectionCache),
          autoMerge: allowsAutoMergeProcessing(task, settings),
          engineActiveSinceMs: settings.engineActiveSinceMs,
          engineActivationGraceMs: settings.engineActivationGraceMs,
          /* FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052): measured merge-lane liveness for the
             transient-merge arm; the read side's pending answer is the mergeQueuedTaskIds suppression
             wrapping this call (see the helper's FNXC block). */
          mergeAgentLastActivityMs: getMergeAgentLastActivityMsForStall(store, task),
        });
      task.inReviewStalled = mergeQueuedTaskIds.has(task.id)
        ? undefined
        : getInReviewStalledSignal(task, {
          now,
          executingTaskIds,
          reviewColumns: reviewColumnsForTask,
          thresholdMs: settings.inReviewStalledThresholdMs,
          autoMerge: allowsAutoMergeProcessing(task, settings),
          engineActiveSinceMs: settings.engineActiveSinceMs,
          engineActivationGraceMs: settings.engineActivationGraceMs,
        } satisfies InReviewStalledContext);
      task.stalledReview = mergeQueuedTaskIds.has(task.id) || hasFreshAgentLogActivity ? undefined : detectStalledReview(task, { now, reviewColumns: reviewColumnsForTask });
      task.retrySummary = computeRetrySummary(task);
      /*
      FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174):
      The canonical "why is this card standing still" answer. Like every sibling signal above it,
      it is evaluated on the PERSISTED steps — the PROMPT.md step sync below can only ADD steps,
      and all four hydration sites keep the same pre-sync evaluation point so the answer cannot
      drift between the detail view and the board. Suppression mirrors `stalledReview` two lines
      up (merge-queued OR fresh agent-log activity), NOT `inReviewStall`'s narrower merge-queue
      gate: a card whose merger is streaming logs is not standing still, whatever its row says.

      FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577):
      The sync below may now also add a SIGNAL (the derived `stepSyncFailure` record), not steps.
      The pre-sync evaluation point is unchanged and stays the contract at all four sites; what the
      parse-failure branch adds is a RE-RUN of this same helper with these same per-pass inputs, so a
      refused card's chip and the merge door's refusal are computed by one authority and cannot drift.
      A card whose plan parses never re-runs anything and its chip is byte-identical to before.
      */
      const detailStallOptions = {
        now,
        settings,
        suppressed: mergeQueuedTaskIds.has(task.id) || hasFreshAgentLogActivity,
        /* FNXC:MergeWindowPhase 2026-12-09-17:58 (RUFU-1392): queue membership threaded for the phase arm. */
        mergeQueued: mergeQueuedTaskIds.has(task.id),
        reviewColumns: reviewColumnsForTask,
        lifecycle: await resolveTaskLifecycleColumns(store, task.id, detailIrCache, detailSelectionCache),
        irCache: detailIrCache,
        selectionCache: detailSelectionCache,
        localColumnByTaskId: new Map([[task.id, task.column]]),
      };
      task.stallReason = await hydrateTaskStallReason(store, task, detailStallOptions);
      /* FNXC:ReviewLaneBypass 2026-09-03-13:15 (RUFU-179): detail-view parity with the board feed.
         Not suppressed on merge-queue or activity — the capability must survive the wedge it is for. */
      applyReviewBypassDecision(task, await resolveReviewBypassForTask(store, task, detailIrCache, detailSelectionCache));
      /* FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4): detail parity with the board
         feed — the card face and the detail drawer refuse the same Retry the API refuses. */
      task.retryRefusal = await resolveRetryRefusalForTask(store, task, task.reviewBypass, detailIrCache, detailSelectionCache);
      /*
      FNXC:TaskDetailPromptResilience 2026-07-10-15:00 (merge port from main):
      PROMPT.md is enrichment for the task detail — NOT essential row data.
      getTask is the shared load for the entire per-task API, so an unguarded
      read/parse throw here turned every per-task operation into a 500 while
      the PROMPT.md-free board list kept working. A read can fail for reasons
      unrelated to the row (EACCES from a root-owned file, EISDIR, symlink
      loop, transient FS error). Degrade to empty prompt / unsynced steps.
      */
      if (task.steps.length === 0) {
        try {
          task.steps = await store.parseStepsFromPrompt(id);
        } catch (err) {
          // FNXC:ListReadPromptParseCache 2026-10-02-11:59 (RUFU-495): a malformed PROMPT.md stays malformed, so this
          // warning used to repeat on every read of the same card (~1.7 lines/s on the production board). Same
          // signal, once per card — and because the gate keys on the CARD ID, once per process across every
          // read surface, not once per surface (RUFU-495 residual pass).
          // FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577): the once-per-card line is now an ERROR-level
          // structured record (task id, absolute spec path, rule code, 1-based line, offending heading), and the
          // SAME failure is attached to the returned row as the derived stepSyncFailure field - the
          // operator-visible channel the log line never was. The chip is then re-derived through the SAME helper
          // with the SAME per-pass inputs (including this site's own suppression), so a refused card's chip
          // quotes the door's own unparsable-plan refusal. The record is the only new input: in this branch
          // steps is still the persisted empty array, and every higher-ranked stall arm still wins on its merits.
          const record = buildStepSyncFailureRecord(join(store.taskDir(id), "PROMPT.md"), err, { taskId: id });
          const detail = `failed to sync steps from PROMPT.md for ${id}: ${record.message}`;
          if (shouldWarnPromptParseFailure(store, id, detail)) {
            storeLog.error(`[task-detail][FNXC:StepSyncFailure] ${detail}`, {
              taskId: id,
              promptPath: record.promptPath,
              code: record.code,
              ...(record.line !== undefined ? { line: record.line } : {}),
              ...(record.heading !== undefined ? { heading: record.heading } : {}),
            });
          }
          task.stepSyncFailure = record;
          task.stallReason = await hydrateTaskStallReason(store, task, detailStallOptions);
        }
      }
      let prompt = "";
      try {
        const promptPath = join(store.taskDir(id), "PROMPT.md");
        if (existsSync(promptPath)) {
          prompt = await readFile(promptPath, "utf-8");
        }
      } catch (err) {
        storeLog.warn(`[task-detail] failed to read PROMPT.md for ${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
      /*
      FNXC:SpecRenderFallback 2026-12-11-03:14 (RUFU-1422):
      An approved plan must never render as "(not yet specified)" while the authoritative `plan`
      task document still holds it. RUFU-367 (2026-12-10): the plan-review gate had passed,
      7 steps were persisted, and the `plan` document (rev 7) carried the full plan, yet two
      independent `fn_task_show` reads rendered the placeholder — the on-disk PROMPT.md was
      transiently ABSENT (measured flapping present/absent across planning passes; the engine
      journal shows no read failure and no product deletion for the card), and this hydration
      degraded to "" with no fallback. All three agent render sites then printed
      `task.prompt || "(not yet specified)"`, contradicting the same card's own gate and step rows.
      Triage already treats the `plan` document as the authoritative fallback when PROMPT.md is
      absent (triage.ts re-planning path), and `mirrorPlanToProjectDb` mirrors the authoritative
      plan under the `plan` document key (engine PLAN_DOCUMENT_KEY = "plan"; core cannot import
      engine, so the literal is repeated here deliberately).

      Invariant: when the on-disk file yields NO usable content (absent, empty/whitespace, or the
      read threw), and a non-empty `plan` document exists, the detail read returns the document
      content. The file, when present and non-empty, always wins — a bootstrap stub is a
      deliberate non-empty "unplanned" signal and file-based planning consumers
      (`isBootstrapPromptStub`, `parseStepsFromPrompt`, triage todo-discovery) keep reading the
      FILE directly and are untouched. Best-effort preserved: a failing document read degrades to
      "" and never throws — `getTask` is the shared per-task API load and must not 500.
      A card with no file and no document still reads "" (the placeholder stays truthful).
      */
      if (prompt.trim().length === 0) {
        try {
          // Duck-typed like every other consumer of this surface: engine mocks may not carry the method.
          if (typeof store.getTaskDocument === "function") {
            const planDocument = await store.getTaskDocument(id, "plan");
            if (typeof planDocument?.content === "string" && planDocument.content.trim().length > 0) {
              prompt = planDocument.content;
            }
          }
        } catch (err) {
          // Same resilience contract as the file read: degrade, never reject the detail load.
          storeLog.warn(`[task-detail] failed to read the plan task document for ${id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return { ...task, prompt };
});
  }

/*
FNXC:WakeDeltaPhantomIds 2026-11-05-07:18 (RUFU-455):
The store-facing seam of the presence predicate documented on `readTaskPresenceRows`. It exists so a
caller that is about to PUBLISH a set of task ids can ask whether each one resolves, in one round trip,
without paying `getTask`'s per-row hydration.

Deliberately NOT `getTask` in a loop, and not a `listTasks()` re-filter: `getTaskImpl` takes
`withTaskLock` and hydrates History, settings, merge-queue state and stall reasons per call, and
`listTasks()` cannot answer for a named id set. Both are wrong costs on a heartbeat cadence
(RUFU-201/615/627/756). Like `getTaskImpl` this is a pure read: no lock, no derived field, no write.
*/
export async function getTaskPresenceImpl(store: TaskStore, ids: string[]): Promise<TaskPresenceRow[]> {
  return readTaskPresenceRows(store.asyncLayer!, ids);
}

export interface ListTasksOptions {
  limit?: number;
  offset?: number;
  /** Exclusive createdAt/id tuple used by bounded Board pages. */
  afterCreatedAt?: string;
  afterId?: string;
  /** Exclusive keyset for the shared queue orders (see `task-queue-order-ops.ts`). */
  afterQueueKey?: TaskQueuePageKey;
  afterIntakeKey?: Pick<TaskQueuePageKey, "createdAt" | "id">;
  /** Exclusive keyset for the board lane's attention order (see `task-queue-order-ops.ts`). */
  afterAttentionKey?: TaskAttentionPageKey;
  /** Gate the attention ladder's required-pre-merge-gate arm; see `ReadLiveTaskRowsOptions`. */
  attentionReviewScope?: boolean;
  /** Historical compatibility snapshots participate only when explicitly requested. */
  includeArchived?: boolean;
  /** Omit heavy detail fields for board-style consumers. */
  slim?: boolean;
  /*
  FNXC:ListReadFieldDeclaration 2026-10-25-23:31 (RUFU-627):
  Declare the WIDE fields this caller reads, and the SELECT stops sending the ones it does not.
  Omitted means today's row. Declared means the same row minus the undeclared wide columns — never a
  different row, and never a field the caller named (see `TaskListReadField` in
  `async/async-persistence.ts` for the closed union and the column each member owns).

  Two consequences a converted caller must own, both enforced rather than documented-only:
  1. A declared field set is part of the read SHAPE, so it is a dimension of `listReadShapeKey`. A
     `fields` read can never join a differently-declared one, memo or in-flight.
  2. Declaring a field set also stops the reader from ENRICHING an undeclared field. `slim` re-parses
     PROMPT.md for every card whose persisted `steps` is empty; a read that does not declare `steps`
     must not pay that per-card file read for a value it said it does not read, so the sync is
     skipped and `steps` stays `[]`. Skipping is the point: the alternative is a per-board fan-out of
     file reads behind a flag whose purpose is to shed work.

  It is NOT a licence to drop a column from a SHARED loader: `log`, `workflow_step_results` and
  `source_metadata` stay in every undeclared projection (RUFU-615's constraint — engine self-healing
  reads `task.log` markers off list-loaded rows). Only a call site with a written field-read audit
  may declare a narrower set.
  */
  fields?: readonly TaskListReadField[];
  /** Restrict to one or several custom-capable column ids. */
  column?: ColumnId;
  columns?: readonly ColumnId[];
  /*
  FNXC:NodeScopedBoardPushdown 2026-12-14-11:40:
  Restrict the row set to one node's responsible set (pinned OR scheduler-routed OR executed OR
  planned — see buildNodeScopePredicate in async/async-persistence.ts). Absent = unscoped. Part of the
  read shape key so a scoped read can never join an unscoped memo/in-flight entry.
  */
  nodeScope?: string;
  /** Exclude one or several custom-capable column ids. */
  excludeColumns?: readonly ColumnId[];
  /** Select the SQL page by creation or latest completion-lane entry. */
  sort?: "created-asc" | "completion-desc" | "completion-date-desc" | "queue-order" | "intake-desc" | "attention-order";
  startupMemo?: boolean;
  /*
  FNXC:ListReadInFlightCoalescing 2026-10-23-21:24 (RUFU-627):
  Default `true` for a non-paginated list read: an identical read already in flight is joined
  instead of re-issued. Pass `coalesce: false` where freshness beats sharing — the idempotency and
  duplicate-probe lookups that must see a just-committed write (planning claim recovery, signal-task
  dedupe, GitHub/GitLab duplicate probes). Ignored by paginated reads, which are never coalesced.
  */
  coalesce?: boolean;
  /**
   * INTERNAL to this module — set only by the coalescing seam on its own re-entrant fetch. It marks
   * the one call that performs the real read behind a shared promise, so `recordReadCall` counts the
   * read once for the caller that started it instead of once for the outer call and once again for the
   * fetch it delegated to. Callers must never set it.
   */
  coalescedFetch?: boolean;
  /** Caller-owned per-pass workflow IR cache; shared only within one read pass. */
  irCache?: Map<string, WorkflowIr>;
  /** Observed definition reads issued during this list pass (zero for warm/builtin IRs). */
  definitionReadTally?: WorkflowDefinitionReadTally;
  /** Forensic-only: include soft-deleted rows. */
  includeDeleted?: boolean;
  /*
  FNXC:WorkflowScheduling 2026-09-06-09:41:
  FN-9261 lets a caller own the per-pass workflow-selection cache and read tally so a list
  hydration batches selection reads once instead of issuing one per row. Both stay optional:
  an omitted cache means the pass allocates its own and the tally is simply not reported.
  */
  selectionCache?: WorkflowSelectionCache;
  selectionReadTally?: WorkflowSelectionReadTally;
  /*
  FNXC:BoardFeedCompaction 2026-09-17-14:49:
  Board/search feed only renders step identity/status (workflow badges, progress bar, memo diff)
  and never a step body, yet every lane row carried reviewer `output`, `notes`, `findings` and
  `priorAttempts` snapshots plus the per-column `summary`: together 61 % of the live Done-lane
  payload (380 KB results + 159 KB summary out of 912 KB). `compactBoardFeed` strips those four
  bodies and `summary` AFTER the row-level derivations — `computeRetrySummary` counts
  `priorAttempts`, so stripping earlier would change derived badges. Omitted means full shape:
  engine `listTasks` consumers (WIP lane tool, dispatch gates) keep reading real bodies.
  */
  compactBoardFeed?: boolean;
  /*
  FNXC:ListTasksDeriveOptOut 2026-09-08-20:58 (RUFU-201):
  Engine timer consumers (triage poll, scheduler tick, gridlock sweep, lane-role sweep) never read a
  UI-only derived board signal, yet every tick paid nine per-row derivations anyway. Those derivations
  are also the ONLY producers of the `task_workflow_selection` and `workflow_prompt_overrides` reads,
  which measured 31.8% and 41.7% of all in-flight statements on a live 22-project instance — the
  overrides table was empty. `derive: false` skips the derivation block AND its pass-level feeders
  (settings, merge-queue set, IR cache, selection prefetch, page-local column map), while keeping the
  SQL fetch, row parsing, slim steps-from-PROMPT.md sync and the `log: []` output shape; derived
  fields stay undefined. Omitted means `true`, because the dashboard board feed must keep every badge
  it renders today — board parity is the hard constraint, so the opt-out is always caller-opt-in.
  */
  derive?: boolean;
  /*
  FNXC:ListTasksExcludeLog 2026-10-10-19:13 (RUFU-615): SUPERSEDES the "documented no-op" contract.
  `excludeLog: true` is now effective on its own. It used to be gated behind `derive: false` because
  `log` was a derivation INPUT — `stalledReview`, `inReviewStall*` and `timedExecutionMs` were computed
  from log entries before any wire stripping, so dropping the column would have silently disabled two
  board badges (FNXC:TaskStoreReads 2026-07-05-15:30). Those five derivations now read the write-time
  columns `timing_total_ms` and `log_recent` instead (see `task-store/task-log-projections.ts`), so a
  deriving caller can ask for a `log`-free row and still get byte-identical badges — proven by
  `__tests__/postgres/task-log-projections.pg.test.ts`.

  `slim` now implies this, and the old reason for refusing it was false. This option used to say that engine
  `slim` sweeps read `log` MARKERS out of the rows they get back — but the slim finalize in `listTasksImpl`
  assigns `task.log = []` on BOTH slim paths (derive-off through `effectiveExcludeLog`, derive-on in the slim
  strip), so no slim consumer could ever have observed a log entry. The gate only guaranteed that every slim
  board scan shipped and JSON-parsed up to ~1000 entries / 3.9 MB per card and threw it away: the `DataRow` +
  `fromJson` mass a production sampling heap profile measured at ~925 MiB of still-live allocations per 180 s
  window (RUFU-615).

  `slim` still carries a second, unrelated cost this option does not touch: `finalizeSlimListTask` re-parses
  PROMPT.md for EVERY task whose persisted `steps` is empty — an unbounded per-pass file read whose cost is
  only knowable from a live census. A caller that wants neither may pass `excludeLog` explicitly.
  */
  excludeLog?: boolean;
}

/*
FNXC:ListTasksDeriveOptOut 2026-09-08-20:58 (RUFU-201):
Pass-level inputs for the derived-signal block ONLY. Each one is a per-pass cost that pays for
itself solely through board badges, which is why `derive: false` never calls this builder. The
profile behind the task measured 281.9 MB / 240 s of short-lived allocations in `listTasksImpl`
and ~19% of CPU in GC, while the live server showed 73.5% of in-flight statements spent on the
selection/override reads these feeders drive.

FNXC:MemoryDiagnosis 2026-10-10-18:52 (RUFU-627):
"short-lived" was the wrong word, and this sentence is why the growth was read as churn for weeks.
A V8 sampling heap profiler run (live samples; samples of collected objects are dropped) over 281 s on
the production process attributed 1.327 GiB of STILL-LIVE allocations to this path: `rowToTask` 0.625 GiB
via `listTasksImpl -> map -> rowToTask`, `DataRow` 0.343 GiB retained from `(root) -> onStreamRead` (the
wire bytes of the same query), `fromJson` 0.218 GiB, `parse` 0.105 GiB -- everything outside this path was
<= 0.013 GiB. The forced-GC floor of that process rose live +33 MiB/min and old_space +27 MiB/min while
large_object_space, new_space, external and arrayBuffers all fell. A `dashboard --no-engine` shadow on the
same DB plateaus at 1.28 GiB across 18 concurrent full-project reads and returns to 0.80 GiB when idle, so
the allocation is pinned only while engine consumers overlap: one fully parsed board is ~0.58 GiB for 2417
rows, ~240 KB of heap per Task against ~30 KB of stored row. Treat this path as retention-capable, not transient.

FNXC:MemoryDiagnosis 2026-10-23-21:24 (RUFU-627):
What this block does NOT claim: no heap-LIMIT breach was ever measured. Every figure above is a used-side
measurement; a headroom sentence requires sampling `v8.getHeapStatistics().heap_size_limit` (or the
runbook's `fusion_retention_heap_used_bytes` / `fusion_retention_heap_limit_bytes` pair) in the same run,
and the withdrawn `0.904 GiB` retained, `0.343 GiB` as a limit, and `213 MB` per-parse figures are not
derivable from this evidence and must not reappear.

Two figures in the original operator diagnosis are corrected here rather than carried forward, because the
code contradicts them. (1) `AutoClaimSnapshotManager` does not retain a whole-board `tasks` array plus a
`tasksById` map: `AutoClaimSnapshot.tasks` is a `ReadonlyArray<AutoClaimCandidate>` and the id index is
local to `rebuildFrom`, so what is pinned is candidate rows — which carry the FULL `description`, not a
first line (`descriptionFirstLine` is carried alongside it). (2) `search_vector` is already absent from the
list projection (`ListReadSearchVectorOmission 2026-10-09-20:07` replaced the `SELECT *`), so its share of
the stored 73.6 MB of row bytes is a stored-table cost, not a per-parse cost. The remaining per-parse wins
are in-flight coalescing and declared field sets, not omitting that column again.

/*
FNXC:WorkflowLifecycleColumns 2026-07-28-18:05 (PR #2479 review, P2):
ONE IR cache for the whole list pass. Without it, every paused row resolved
its workflow independently, repeating workflow-definition and prompt-override
reads for a board with many paused cards on the same workflow. Caller-owned by
design (U1's `resolveTaskLifecycleColumns` takes the cache for exactly this),
so reads scale with the number of WORKFLOWS, not the number of cards.

/*
FNXC:WorkflowScheduling 2026-09-05-23:12: List hydration prefetches once per pass; getTaskImpl remains individual because one row has no N+1. The tally reports store-internal reads to callers without changing badge fallback semantics.

/*
FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174): the stall derivation's dependency resolver
answers any reference covered by THIS page from the page's own rows — a board feed normally
carries a blocker and its blocked card together, so the common case stays zero-read. Built
from the raw rows because `pgRowToTaskRow` would parse every step/JSON column twice.

/*
FNXC:SqliteFinalRemoval 2026-06-26-10:30:
Compute staleness thresholds once for the whole list pass, mirroring the SQLite path. The
ageStaleness/stalePausedReview/stalePausedTodo signals are derived at read time and must be
hydrated in backend mode too (VAL-CROSS-001 board parity).
*/
type ListDeriveFeed = {
  settings: Settings;
  mergeQueuedTaskIds: Set<string>;
  listPassIrCache: Map<string, WorkflowIr>;
  listPassSelectionCache: WorkflowSelectionCache;
  localColumnByTaskId: Map<string, string>;
  staleThresholds: TaskAgeStalenessThresholds;
};

async function buildListDeriveFeed(
  store: TaskStore,
  filteredRows: Record<string, unknown>[],
  options?: ListTasksOptions,
): Promise<ListDeriveFeed> {
  /*
  FNXC:TasksListReadScope 2026-11-20-06:45 (RUFU-585):
  The page's id set is computed once and reused by every per-pass read below, because the page IS
  the bound: `filteredRows` is already the SQL page, so a pass for 20 cards must not read the
  cluster's merge queue or every workflow selection in the project. Same ids feed the selection and
  IR prefetches below, which is what keeps the pass's read count a function of the page.
  */
  const pageIds = filteredRows.map((row) => String(row.id));
  const settings = await store.getSettingsFast();
  const mergeQueuedTaskIds = await store.getMergeQueuedTaskIdsAsync(pageIds);
  /* FNXC:WorkflowScheduling 2026-09-09-15:13 (merge origin/main f59f9ead92 -> main): FN-9261 lets the caller
     own the per-pass IR cache and count store-internal definition reads. Both were added to the inline prelude
     upstream still had; RUFU-201 moved that prelude here, so they are honored here. */
  const listPassIrCache = options?.irCache ?? new Map<string, WorkflowIr>();
  const listPassSelectionCache = options?.selectionCache ?? new Map<string, import("../workflows/workflow-ir-resolver.js").WorkflowSelection | undefined>();
  const listSelectionReads = await prefetchWorkflowSelections(store, pageIds, listPassSelectionCache);
  if (options?.selectionReadTally) {
    options.selectionReadTally.batched += listSelectionReads.batched;
    options.selectionReadTally.singles += listSelectionReads.singles;
  }
  /* FNXC:WorkflowScheduling 2026-09-05-23:12: one IR read per definition per pass, not per row; the tally
     reports store-internal reads to callers without changing badge fallback semantics. */
  await prefetchWorkflowIrs(store, pageIds, listPassIrCache, listPassSelectionCache, options?.definitionReadTally);
  const localColumnByTaskId = new Map<string, string>();
  for (const pgRow of filteredRows) {
    if (typeof pgRow.id === "string" && typeof pgRow.column === "string") {
      localColumnByTaskId.set(pgRow.id, pgRow.column);
    }
  }
  const staleThresholds: TaskAgeStalenessThresholds = {
    inProgressWarningMs: settings.staleInProgressWarningMs,
    inProgressCriticalMs: settings.staleInProgressCriticalMs,
    inReviewWarningMs: settings.staleInReviewWarningMs,
    inReviewCriticalMs: settings.staleInReviewCriticalMs,
  };
  return { settings, mergeQueuedTaskIds, listPassIrCache, listPassSelectionCache, localColumnByTaskId, staleThresholds };
}

/*
FNXC:ListTasksDeriveOptOut 2026-09-08-20:58 (RUFU-201):
The list-read tail shared by the derived and opted-out paths, so opting out cannot also change the
`steps` contract. Kept as a plain function (not a component/nested closure) so both callers
reconcile the same shape.

/*
FNXC:TaskDetailPromptResilience 2026-07-10-16:00 (merge port from main):
an unreadable PROMPT.md must not reject this Promise.all and 500 the
entire board list — degrade to the persisted (empty) steps and log.

FNXC:ListReadFieldDeclaration 2026-10-25-23:31 (RUFU-627):
`stepsDeclared` is the caller's declaration, and it gates the PROMPT.md sync. That sync exists to
restore a value the persisted row lacks, so running it for a field the caller declared it does not
read would trade a dropped column for one `existsSync` + `readFile` per card — the unbounded per-pass
file-read fan-out this file's own `slim` documentation warns about. A declared read without `steps`
therefore returns the `rowToTask` default (`[]`) and performs ZERO parses.

FNXC:ListReadPromptParseCache 2026-11-11-04:57 (RUFU-495 residual pass):
State what the funnel this tail calls actually is, because an earlier revision of this file described it
as an unbounded per-pass file read. It is a memo: per `TaskStore` instance, validated by the file's
mtime + size on every call (never a TTL), bounded by `PROMPT_STEPS_CACHE_MAX` with oldest-first eviction
on every insert — including the remembered-failure insert, which used to be unchecked — and it hands the
caller a COPY so no read surface can write into cached state. Cost of a warm list read is therefore one
`stat` per card whose persisted `steps` is empty, and a real read plus parse at most once per card per
process; the malformed case costs one `stat` and rethrows the remembered failure. Two ways in stay off
this path entirely and both stay required: a card with persisted steps, and a read whose field
declaration omits `steps`.
*/
/*
FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577):
This tail is shared by the deriving list pass and the `derive: false` opt-out pass (RUFU-201). The
fifth parameter carries the deriving pass's stall-derivation context and is present ONLY on that pass:
when a plan parse fails here, the derived `stepSyncFailure` field is attached to the object actually
returned (never a pre-spread local - both return paths spread `task`), and the site's `stallReason` is
re-derived through the SAME helper with the SAME per-pass inputs and the site's own suppression, so a
refused card's chip quotes the merge door's own unparsable-plan refusal. On the opt-out pass the field
and any re-derivation stay undefined BY CONSTRUCTION: an opted-out consumer receives no derived badge.
*/
async function finalizeSlimListTask(
  store: TaskStore,
  task: Task,
  slim: boolean,
  stepsDeclared: boolean,
  rederive?: Parameters<typeof hydrateTaskStallReason>[2],
): Promise<Task> {
  if (!slim || !stepsDeclared || task.steps.length > 0) {
    return task;
  }
  try {
    const steps = await store.parseStepsFromPrompt(task.id);
    return steps.length > 0 ? { ...task, steps } : task;
  } catch (err) {
    // FNXC:ListReadPromptParseCache 2026-10-02-11:59 (RUFU-495): a malformed PROMPT.md stays malformed, so this
    // warning used to repeat on every read of the same card (~1.7 lines/s on the production board). Same
    // signal, once per card — and because the gate keys on the CARD ID, once per process across every read
    // surface, not once per surface (RUFU-495 residual pass).
    // FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577): ERROR-level structured record plus the derived
    // field on the returned object; re-derivation only on the deriving pass (see the note above).
    const record = buildStepSyncFailureRecord(join(store.taskDir(task.id), "PROMPT.md"), err, { taskId: task.id });
    const detail = `failed to sync steps from PROMPT.md for ${task.id} during listTasks: ${record.message}`;
    if (shouldWarnPromptParseFailure(store, task.id, detail)) {
      storeLog.error(`[task-detail][FNXC:StepSyncFailure] ${detail}`, {
        taskId: task.id,
        promptPath: record.promptPath,
        code: record.code,
        ...(record.line !== undefined ? { line: record.line } : {}),
        ...(record.heading !== undefined ? { heading: record.heading } : {}),
      });
    }
    if (!rederive) return task;
    const failed: Task = { ...task, stepSyncFailure: record };
    failed.stallReason = await hydrateTaskStallReason(store, failed, rederive);
    return failed;
  }
}

/*
FNXC:ListReadInFlightCoalescing 2026-10-23-21:24 (RUFU-627):
One read-shape key, built here and used by BOTH the startup memo and the in-flight coalescing map,
so the two key domains cannot drift. Its dimensions were the memo's six.

FNXC:ListReadShapeDimensions 2026-10-25-23:31 (RUFU-627):
The six were the MEMO's complete set, and the memo does not need more because its gate
(`!isWatching && slim`) already pins `slim`, and a compacted or log-free feed never reached it. The
in-flight map has no such gate — it coalesces slim and full rows alike — so the same six were NOT
enough for the second consumer of this helper: `{slim: true}` and `{slim: false}` of every other
identical dimension shared one promise, and the caller whose shape the starter did not ask for was
served the other's rows (a `slim: false` joiner of a `slim: true` fetch received `log: []` and
`timedExecutionMs`, i.e. a silently board-shaped row). `compactBoardFeed` and `excludeLog` have the
same defect, and `fields` would have inherited it. So the rule is now stated over the key itself
rather than inherited from the memo: every dimension that changes the RESULT SHAPE is a dimension of
this key. `slim`, `log`, `compact` and `fields` are added; the memo gains segments it can never vary
within its own gate, which costs it nothing and keeps one helper authoritative (Decision 1).

Paginated and keyset reads stay excluded by the gate, not by becoming dimensions: a promise keyed by
a shape cannot describe WHICH page it holds.

FNXC:StartupSlimListMemo 2026-09-09-03:55 (RUFU-201 code-review remediation):
`includeDeleted` is a result-shape dimension and is not optional. Soft deletion stamps the historical
`archived` sentinel column, so a non-`includeArchived` read hides tombstones via the column filter as
well; the shapes that actually diverge are `includeArchived: true` reads (admin/forensic surfaces, e.g.
`?includeDeleted=true`), where only `deleted_at IS NULL` separates live from forensic. Sharing one
entry across that pair serves either caller the other's tombstone set — a wrong-payload defect, not a
perf win. The RUFU-201 TTL raise (2.5 s -> 15 s) had widened that window sixfold.

Deliberately absent: `cursor`, `limit`, `offset`, `after*`. Those reads are excluded by the
non-paginated gate instead, and a dimension the memo does not carry is exactly the drift this helper
exists to prevent.
*/
export function listReadShapeKey(options?: ListTasksOptions): string {
  return [
    (options?.includeArchived ?? false) ? "all" : "active",
    options?.column ?? "*",
    options?.columns?.join(",") ?? "*",
    options?.excludeColumns?.join(",") ?? "*",
    // FNXC:NodeScopedBoardPushdown 2026-12-14-11:40: a scoped read must never join an unscoped memo/in-flight entry.
    options?.nodeScope ? `node:${options.nodeScope}` : "node:*",
    options?.sort ?? "created-asc",
    // FNXC:ListTasksDeriveOptOut 2026-09-08-20:58 (RUFU-201): a derived snapshot must never
    // serve an opted-out caller, nor a raw one the board. `derive` is part of the result shape.
    options?.derive !== false ? "derive" : "raw",
    options?.includeDeleted ? "deleted" : "live",
    /*
    FNXC:ListReadShapeDimensions 2026-10-25-23:31 (RUFU-627):
    The four result-shape dimensions the memo's six could not carry, because the memo's own gate made
    them constant. Order is irrelevant; distinctness is the whole contract. `log` uses the EFFECTIVE
    decision (`excludeLog` or `slim`), matching `effectiveExcludeLog` below, because that is the
    value that decides whether `Task.log` arrives as entries or as `[]`. `fields` is spelled by the
    same helper that builds the projection cache, so two callers cannot declare one set two ways.
    */
    (options?.slim ?? false) ? "slim" : "full",
    (options?.excludeLog === true || (options?.slim ?? false)) ? "nolog" : "log",
    options?.compactBoardFeed ? "compact" : "wide",
    /*
    FNXC:BoardFeedProjection 2026-11-08-20:54 (RUFU-902):
    The board-feed projection is a fifth row shape, and the memo and the in-flight map must never
    serve one shape for another — that is the defect RUFU-627 added this key to close. The flag is
    read from the environment, which is process-constant, but the segment is still derived from the
    EFFECTIVE decision rather than from the flag alone: a caller that never asked for a compact feed
    must key exactly as it does today, so the flag being ON cannot perturb a non-board caller's key.
    */
    options?.compactBoardFeed && isBoardFeedProjectionEnabled() ? "feedproj" : "feedwide",
    normalizeTaskListReadFields(options?.fields),
  ].join(":");
}

/*
FNXC:ListReadInFlightCoalescing 2026-10-23-21:24 (RUFU-627):
Coalescing gate. Shares the memo's non-paginated gate — `limit`/`offset` both undefined — for slim
and full rows alike, because the measured growth happens in processes that `watch()` and the admission
lanes read `slim: false`. A paginated read is never coalesced: the shape key does not describe a page,
so a promise keyed by it would serve one page's rows to a caller that asked for another. Keyset cursors
(`afterCreatedAt`/`afterId`/`afterQueueKey`/`afterIntakeKey`) are the same hazard in a different shape
and are excluded for the same reason — not by becoming key dimensions.
*/
/*
FNXC:TaskLogProjections 2026-11-20-16:41 (RUFU-636):
THE LOG-FREE SUFFICIENCY GATE.

RUFU-615 shipped an envelope sufficiency proof and no reader for it; RUFU-312 then made EVERY list read
log-free while still deriving the stall badges. So since that cutover every board refresh answers the
churn badge and the in-review-quiet badge from an envelope nobody proved, and an envelope that cannot
prove its window silently answers "not stalled", `0 ms`, or an undercounted `matchCount` — a number that
is embedded in the operator-visible stall-reason sentence and therefore may not be approximate.

This pass is the reader that was promised. It asks the ONE sufficiency decision the same two questions the
served derivations ask it — the windowed churn arithmetic scoped to `TASK_LOG_ENVELOPE_SCOPE_WINDOW_MATCH`
at `now - STALLED_REVIEW_WINDOW_MS`, and the two MAX stamps scoped to `TASK_LOG_ENVELOPE_SCOPE_MAX_STAMPS`
with no window at all — and takes the rows whose envelope cannot answer EITHER. Those rows get their
recent History back through ONE `readTaskLogEntriesBatch` statement bounded per row to the horizon the
served badges consult, never to the retention limit: a full-retention transfer would re-import exactly the
byte cost the log-free read exists to remove.

FOUR ground-truth proofs decide whether the fetched window may ANSWER (`withholdReasonForGatedRow`), and
they exist because the side table is not automatically the truth: `appendTaskLogEntries` authors the rollup
over the MERGED legacy+side view while `entry_count` stores the SIDE-row count, and
`catchUpLegacyTaskLogEntries` copies legacy lines only when stamped `>= backfilledAt` for 200 tasks per
pass. So an envelope can name an in-window History line `project.task_log_entries` never received, and
`TaskLogRollupRow.entryCount` is no completeness witness for it (a count of side rows cannot prove the
contents of a view that was never the side rows). A newest-only freshness comparison CANNOT see that gap:
the window can hold a line newer than anything the author saw while missing the older in-window line the
author counted, and deriving from it yields a `matchCount` LOWER than today's. That is why proof 4 requires
the returned window to contain every timestamp the picked envelope itself names inside the horizon. A rule
that cannot prove ground truth is not a weaker repair, it is a WORSE answer than the card already had, so
every failed proof keeps today's envelope-derived answer verbatim and tallies its fixed reason.

What the pass may not do, each because it was the defect this card found:
- merge a hydrated-empty `row.log` with the fetched entries. On a log-free row that array is the `[]`
  `pgRowToTaskRow` itself calls "indistinguishable from an empty history", so the merge would turn an
  undercounted badge into no badge at all. `mergeTaskLogViews` stays exactly where it runs today: the
  log-LOADED leg. The fetched entries are a derivation input ONLY — the served row keeps `log: []`.
- serve `timedExecutionMs`. `computeTimedExecutionMs` sums `N ms` figures off `[timing]` entry text and
  reads no timestamp, so a horizon-bounded read would UNDERCOUNT the whole-History sum both authors
  already store exactly. Leaving it on `timingTotalMs` is cheaper AND more accurate.
- widen the payload or re-read the world. Sufficient rows are byte-identical and cost zero statements;
  at most one statement runs per pass however many rows needed it; gated rows are capped by
  `LOG_RECENT_SUFFICIENCY_GATE_ROW_CAP`; the over-cap population and every withheld reason are reported
  through ONE `storeLog.warn`, never by a new payload field — an `unknown` field would change every
  consumer's read shape to describe a population the census expects to be near zero, and the honest
  `unknown` is RUFU-635's `settled` activity marker, not this card's invention.
- carry a withhold across passes. No episode survives this call on purpose: a card whose catch-up has
  since copied the missing line is exactly the card the next pass must repair, and a standing withhold
  would delay that repair while the per-pass row cap already bounds what it costs.
*/
interface LogFreeSufficiencyGate {
  /** Rows whose four proofs held: derive their badges from these entries instead of from the envelope. */
  repaired: ReadonlyMap<string, TaskLogEntry[]>;
  /** Rows whose fallback was refused, with the fixed reason. Today's answer stands for each of them. */
  withheld: ReadonlyMap<string, TaskLogSufficiencyWithholdReason>;
}

const LOG_FREE_GATE_NOTHING: LogFreeSufficiencyGate = { repaired: new Map(), withheld: new Map() };

/** The envelope pair exactly as {@link pickTaskLogEnvelope} returns it — the row's newest author already won. */
interface PickedTaskLogEnvelope {
  readonly timingTotalMs: number | null;
  readonly logRecent: TaskLogRecentEnvelope | null;
}

/**
 * One gate pass over a page's log-free rows. `picksByRowId` must already hold each candidate row's PICKED
 * envelope (the caller picked it for `pickTaskLogEnvelope` anyway; picking twice per row is how two
 * answers to one question are born). Returns empty maps — no statement, no warning — when no row needs it.
 */
async function gateLogFreeEnvelopeRows(
  store: TaskStore,
  nowMs: number,
  inReviewStalledThresholdMs: number | undefined,
  picksByRowId: ReadonlyMap<string, PickedTaskLogEnvelope>,
): Promise<LogFreeSufficiencyGate> {
  if (picksByRowId.size === 0) return LOG_FREE_GATE_NOTHING;
  const churnWindowStartMs = nowMs - STALLED_REVIEW_WINDOW_MS;
  const candidates: string[] = [];
  const hasEnvelope = new Map<string, boolean>();
  for (const [rowId, pick] of picksByRowId) {
    const envelope = pick.logRecent;
    const windowed = taskLogEnvelopeProves(envelope, { windowStartMs: churnWindowStartMs });
    const unstamped = taskLogEnvelopeProves(envelope, { windowStartMs: null });
    hasEnvelope.set(rowId, envelope !== null);
    if (
      !sufficiencyProves(windowed, TASK_LOG_ENVELOPE_SCOPE_WINDOW_MATCH)
      || !sufficiencyProves(unstamped, TASK_LOG_ENVELOPE_SCOPE_MAX_STAMPS)
    ) candidates.push(rowId);
  }
  if (candidates.length === 0) return LOG_FREE_GATE_NOTHING;

  const repaired = new Map<string, TaskLogEntry[]>();
  const withheld = new Map<string, TaskLogSufficiencyWithholdReason>();
  const { selected, overCap } = pickSufficiencyGateRows({ candidates, hasEnvelope });
  for (const rowId of overCap) withheld.set(rowId, "over-row-cap");
  if (selected.length === 0) {
    announceWithheldHistory(withheld);
    return { repaired, withheld };
  }

  /*
  The bound is the horizon instant in the ISO shape the writer and migration 0093 use, because
  `task_log_entries.timestamp` is `text` and its ordering — like the `>=` inside
  `readTaskLogEntriesBatch` — is lexicographic. EVERY gated row carries it: an absent or `null` bound is
  the UNBOUNDED arm, which is the lossless default for the log-loaded merge and a full-retention transfer
  here. The horizon duration itself comes from `horizonFromServedWindows`, the one place that knows which
  windows the served badges read.
  */
  /*
  The horizon is resolved against the SAME default the badge resolves against. `settings.inReviewStalledThresholdMs`
  is unset on most projects, and `getInReviewStalledSignal` answers that case with
  `DEFAULT_IN_REVIEW_STALLED_THRESHOLD_MS` (24 h). Passing the raw `undefined` here would have
  `horizonFromServedWindows` fall back to the churn window alone (1 h) — a horizon SHORTER than the window
  the served badge consults, which is the undercount-by-bound this card exists to remove, in a new shape.
  */
  const horizonDurationMs = horizonFromServedWindows(inReviewStalledThresholdMs ?? DEFAULT_IN_REVIEW_STALLED_THRESHOLD_MS);
  const horizonMs = nowMs - horizonDurationMs;
  const bound = taskLogHistoryReadBound(nowMs, horizonDurationMs);
  const layer = store.asyncLayer;
  if (!layer) return LOG_FREE_GATE_NOTHING;
  const bounds = new Map<string, string>();
  for (const rowId of selected) bounds.set(rowId, bound);
  const fetched = await readTaskLogEntriesBatch(layer.db, taskLogProjectId(layer), selected, {
    cap: LOG_RECENT_SUFFICIENCY_READ_ROW_CAP,
    bounds,
  });
  for (const rowId of selected) {
    const entries = fetched.get(rowId) ?? [];
    const reason = withholdReasonForGatedRow({
      envelope: picksByRowId.get(rowId)?.logRecent ?? null,
      entries,
      readCap: LOG_RECENT_SUFFICIENCY_READ_ROW_CAP,
      bound,
      horizonMs,
    });
    if (reason === null) repaired.set(rowId, entries);
    else withheld.set(rowId, reason);
  }
  announceWithheldHistory(withheld);
  return { repaired, withheld };
}

/**
 * The gate's single voice. One line per pass naming how many cards kept today's answer and every fixed
 * reason — never one line per card, and never a payload field. The reason vocabulary is fixed in
 * `task-log-projections.ts`, so this line is groupable without parsing prose.
 */
function announceWithheldHistory(withheld: ReadonlyMap<string, TaskLogSufficiencyWithholdReason>): void {
  if (withheld.size === 0) return;
  const tally = new Map<string, number>();
  for (const reason of withheld.values()) tally.set(reason, (tally.get(reason) ?? 0) + 1);
  const reasons = [...tally.entries()].map(([reason, count]) => `${reason}=${count}`).sort().join(", ");
  storeLog.warn(
    `[log-recent-sufficiency] ${withheld.size} card(s) kept their envelope-derived stall badge because a bounded History re-read could not prove it holds their History: ${reasons}`,
  );
}

function isCoalescableListRead(options?: ListTasksOptions): boolean {
  return (options?.coalesce ?? true)
    && options?.limit === undefined
    && options?.offset === undefined
    && options?.afterCreatedAt === undefined
    && options?.afterId === undefined
    && options?.afterQueueKey === undefined
    && options?.afterIntakeKey === undefined
    && options?.afterAttentionKey === undefined;
}

export async function listTasksImpl(store: TaskStore, options?: ListTasksOptions): Promise<Task[]> {
    /*
    FNXC:ListReadInFlightCoalescing 2026-10-23-21:24 (RUFU-627):
    A joiner returns before `recordReadCall`, so the attribution counter counts the ONE underlying
    read instead of one per caller — which is the number this path's cost is actually proportional
    to, and what Step 3's per-evaluation assertions measure. The starter still records once, and a
    memo hit still records as it did before this change.
    */
    const coalesceKey = isCoalescableListRead(options) ? listReadShapeKey(options) : null;
    if (coalesceKey) {
      const joined = store.listReadInFlight.get(coalesceKey);
      if (joined) return await joined;
    }
    if (options?.coalescedFetch !== true) {
      /*
      FNXC:ReadAttribution 2026-10-21-00:36 (RUFU-756):
      4 338 index scans on `tasks` in a 75 s window (58 per second) while the measured allocation is
      row parsing. The caller cannot be recovered from a heap or CPU profile, so it is captured here.
      */
      recordReadCall(store, "listTasks");
    }
    /*
    FNXC:TaskArchiveRemoval 2026-09-04-18:25:
    Ordinary task reads are live-only by default. Cold archive snapshots remain available solely to
    explicit migration and forensic callers; an omitted compatibility flag must never resurrect
    historical rows into schedulers, APIs, or workflow scans.
    */
    const includeArchived = options?.includeArchived ?? false;
    const slim = options?.slim ?? false;
    /*
    FNXC:ListReadFieldDeclaration 2026-10-25-23:31 (RUFU-627):
    Whether the caller declared `steps` decides TWO things below: the SQL column (in
    `resolveLiveTaskRowProjection`) and whether the slim PROMPT.md sync may run at all. An undeclared
    read behaves as today.
    */
    const stepsDeclared = options?.fields === undefined || options.fields.includes("steps");
    const columnFilter = options?.column;
    // FNXC:ListTasksDeriveOptOut 2026-09-08-20:58 (RUFU-201): see `derive` on ListTasksOptions.
    const deriveUiSignals = options?.derive !== false;
    const startupMemoEnabled = options?.startupMemo ?? (!store.isWatching && slim);

    if (startupMemoEnabled && slim && options?.limit === undefined && options?.offset === undefined) {
      const memoKey = listReadShapeKey(options);
      const now = Date.now();
      const cached = store.startupSlimListMemo.get(memoKey);
      if (cached && cached.expiresAt > now) {
        /*
        FNXC:StartupSlimListMemo 2026-09-08-21:35 (RUFU-201):
        The hit path deep-copied the snapshot through JSON on EVERY hit — for a board that is the
        whole payload parsed and re-stringified per call (the RunFusion board measured ~5.4 MB),
        which is exactly the short-lived allocation churn the profile blamed for ~19% of CPU in GC.
        A snapshot is frozen at fill time and shared as-is, so a hit costs one awaited promise.
        Consumers therefore get a read-only view of a memoized board list: mutating one now throws
        instead of silently handing the next consumer a mutated row.
        */
        return await cached.promise;
      }

      const fetchPromise = (async () => {
        const memoTasks = await store.listTasks({ ...options, startupMemo: false });
        /*
        FNXC:StartupSlimListMemo 2026-09-08-21:35 (RUFU-201): freeze ONCE at fill, not per hit
        (KTD-4). A board snapshot is rebuilt from the row each read — the derived badges a caller
        might have wanted to change are recomputed, never patched onto the cache.
        */
        for (const memoTask of memoTasks) Object.freeze(memoTask);
        return Object.freeze(memoTasks) as Task[];
      })();
      store.startupSlimListMemo.set(memoKey, {
        expiresAt: now + TaskStore.STARTUP_SLIM_LIST_MEMO_TTL_MS,
        promise: fetchPromise,
      });
      try {
        return await fetchPromise;
      } catch (error) {
        store.startupSlimListMemo.delete(memoKey);
        throw error;
      }
    }

    if (coalesceKey) {
      /*
      FNXC:ListReadInFlightCoalescing 2026-10-23-21:24 (RUFU-627):
      Register-then-delegate: the registered promise re-enters this seam with `coalesce: false`, so
      the real fetch path stays one code path and the entry is published synchronously in the caller's
      own tick — a second identical read issued in the same tick is guaranteed to join it rather than
      race past it. The entry is deleted only if it is still OURS, so a cache clear followed by a new
      fetch is never destroyed by the older fetch settling late.

      The shared result is frozen once at fill (the memo's KTD-4 rule): N consumers receive one
      materialization, so a consumer that mutated the board in place would corrupt the others'
      snapshot. Freezing makes that fail loudly instead.
      */
      const sharedFetch = (async (): Promise<Task[]> => {
        const rows = await listTasksImpl(store, { ...options, coalesce: false, coalescedFetch: true });
        for (const row of rows) Object.freeze(row);
        return Object.freeze(rows) as Task[];
      })();
      store.listReadInFlight.set(coalesceKey, sharedFetch);
      try {
        return await sharedFetch;
      } finally {
        if (store.listReadInFlight.get(coalesceKey) === sharedFetch) {
          store.listReadInFlight.delete(coalesceKey);
        }
      }
    }

    // FNXC:RuntimePersistenceAsync 2026-06-24-10:55:
    // Backend-mode listTasks: read live task rows via async helper, convert to
    // Tasks, and hydrate derived fields.
        const layer = store.asyncLayer!;
    /*
    FNXC:TaskStoreReads 2026-07-05-15:30:
    The `log` column must be fetched even in slim mode: the server derives
    `stalledReview` (reenqueue-churn / invalid-transition heuristics) and
    `timedExecutionMs` from log entries BEFORE stripping the log from the
    wire response, exactly like the SQLite path's slim projection (which
    also selected `log` for this reason). The earlier `excludeLog: slim`
    optimization silently disabled both signals on board listings.
    Pass `includeDeleted` through for forensic reads (VAL-DATA-006).

/*
    FNXC:TaskStoreReadsPerf 2026-07-11 (PR #1793 review):
    The column filter and pagination are pushed into SQL (readLiveTaskRows
    WHERE + ORDER BY + LIMIT/OFFSET) instead of fetching the whole table and
    filtering/slicing here — out-of-page rows no longer pay wire transfer or
    per-task hydration (stall signals, PROMPT.md step sync). The SQL order
    (created_at, numeric id suffix) matches the JS comparator below, so the
    page content is identical to the old client-side slice.
    */
    const paginationOffset = Math.max(0, options?.offset ?? 0);
    const paginationLimit = options?.limit !== undefined ? Math.max(0, options.limit) : undefined;
    /*
    FNXC:ForkedProductLine 2026-11-21-21:21 (RUFU-564):
    Explicit migration/forensic reads compose live rows with cold snapshots before global pagination.
    A column filter admits cold storage only when it names a lane the project actually declares for the
    `archived` trait, so d3204c1eeb's fixed sentinel is replaced by the resolved answer. Its companion
    claim ("no workflow archive role participates") was false on the upstream vocabulary and is deleted
    with it; the legacy id stays the fallback arm inside `resolveArchivedLanes`, so an unreadable
    vocabulary still answers for migration-era rows.

    FNXC:LaneVocabularyMemo 2026-12-15-14:19 (RUFU-1359):
    The hidden-lane filter is the hottest per-call vocabulary read in the product: every board fan-out
    paid a full definition-list read plus IR parse for a `Set<string>` that is identical between
    calls (measured in RUFU-1359 Step 0: 52 runtime backends against a 10-connection ceiling while the
    definition SQL itself was a 7-row seq scan). This read only FILTERS a query, so its failure
    direction is bounded - one request hides one lane too many or too few until the 5 s TTL lapses -
    and it takes the epoch-bound memo. The decision that MOVES a row (`resolveDeclaredArchivedLanes`)
    stays live; the consumer-split test pins that boundary.
    */
    const historicalSentinels = await resolveArchivedLanes(store, { memo: "epoch-bound" });
    /*
    FNXC:RestoreArchiving 2026-12-02-14:07 (RUFU-564):
    The lane set an un-scoped board read must hide, or `undefined` when this read is already column-scoped
    (an explicit `column`/`columns`/`excludeColumns` selection decides its own scope) or when the caller
    asked for archived rows. An empty or unresolved vocabulary also yields `undefined`, and the literal
    fallback at `excludeColumn` answers — the same degraded arm `LEGACY_ARCHIVE_LANES` documents.
    */
    const implicitArchiveExclusion = !columnFilter && !options?.columns && !options?.excludeColumns && !includeArchived;
    const resolvedArchiveExclusion = implicitArchiveExclusion && historicalSentinels && historicalSentinels.size > 0
      ? historicalSentinels
      : undefined;
    const columnFilterIsHistorical = columnFilter !== undefined
      && (historicalSentinels && historicalSentinels.size > 0 ? historicalSentinels : LEGACY_ARCHIVE_LANES).has(columnFilter);
    const includeColdStorage = includeArchived && (!columnFilter || columnFilterIsHistorical);
    const boundedMergedPrefix = includeColdStorage && paginationLimit !== undefined
      ? paginationOffset + paginationLimit
      : undefined;
    const sqlPaginated = (!includeColdStorage && (paginationLimit !== undefined || paginationOffset > 0))
      || boundedMergedPrefix !== undefined;
    /*
    FNXC:ListTasksDeriveOptOut 2026-09-08-20:58 (RUFU-201):
    `log` has exactly two readers in this function — the `stalledReview` derivation and slim's
    `timedExecutionMs` — so an opted-out slim consumer needs none of it and the projection drops it
    (avg 11 KB/row on the live table). `rowToTask` maps a missing column to `log: []`, so the row
    shape on the wire is unchanged. This does NOT revive `excludeLog: slim` for deriving consumers:
/*
    FNXC:TaskStoreReads 2026-07-05-15:30 above restored the log read precisely because dropping it
    silently disabled both signals on the board.

/*
    FNXC:ListTasksExcludeLog 2026-09-09-01:48 (RUFU-202):
    The `!deriveUiSignals` half of this condition stays load-bearing, but slim is no longer the only
    way to ask for the drop: an explicitly opted-out non-slim consumer may now request it per call
    site. So the gate is `derivation off AND (slim || caller asked)` — derivation on always keeps
    `log`, and derivation off only drops it when somebody declared they do not read it.

    FNXC:TaskLogProjections 2026-10-10-19:13 (RUFU-615):
    The `!deriveUiSignals` veto is GONE, and that is the whole point of the two new columns. `log` was a
    derivation input only because the five log-derived signals were computed here; they now read
    `timing_total_ms` + `log_recent`, so an explicit `excludeLog: true` reaches the SELECT even while
    deriving and the badges stay byte-identical (proven in
    `__tests__/postgres/task-log-projections.pg.test.ts`).

    FNXC:ListTasksExcludeLog 2026-10-12-16:50 (RUFU-615 tranche 5):
    The `slim` veto is GONE, because it guarded a column nothing could read. The sentence it replaced claimed
    slim sweeps need `log` MARKERS from their rows, which this function's own slim strip (`task.log = []` on
    the derive-on path as well) makes impossible. The three log-derived signals on the derive-on slim path
    (`detectStalledReview`, `getInReviewStalledSignal`, `timedExecutionMs`) run BEFORE that strip and already
    fall back to `timing_total_ms` + `log_recent` — the same route an explicit `excludeLog: true` caller has
    taken since RUFU-615 — so omitting the column is row-shape-neutral and removes the parse cost instead.
    */
    const effectiveExcludeLog = options?.excludeLog === true || slim;
    /*
    FNXC:BoardFeedProjection 2026-11-08-20:54 (RUFU-902):
    The cost-badge decision was resolved here already, just BELOW the query, so hoisting it above is
    value-identical: `resolveBoardFeedCostVisibility` answers from the store's merged settings cache
    and reads no row. It has to be hoisted because the projection needs the decision before it can
    choose the column set — the badge columns are dropped in the SELECT rather than after hydration.
    One resolution per pass either way, never one per card.
    */
    const boardCostVisible = options?.compactBoardFeed ? await resolveBoardFeedCostVisibility(store) : false;
    const boardFeedProjection = options?.compactBoardFeed === true && isBoardFeedProjectionEnabled();
    const filteredRows = await readLiveTaskRows(layer, {
      ...(effectiveExcludeLog ? { excludeLog: true } : {}),
      /*
      FNXC:BoardFeedProjection 2026-11-08-20:54 (RUFU-902):
      Spread-guarded exactly like `fields` above, so with the flag OFF — the default on every
      deployment — the options object sent to the reader is the one it receives today, byte for byte.
      */
      ...(boardFeedProjection ? { boardFeed: { includeTokenUsage: boardCostVisible } } : {}),
      /*
      FNXC:ListReadFieldDeclaration 2026-10-25-23:31 (RUFU-627):
      Passed through verbatim: this layer decides the column set, and the row→Task decode below needs
      no branch for it because an undeclared column simply never arrives. Spread-guarded so an
      undeclared read sends the SAME options object shape it sends today.
      */
      ...(options?.fields ? { fields: options.fields } : {}),
      includeDeleted: options?.includeDeleted,
      column: columnFilter ?? undefined,
      columns: options?.columns,
      /*
      FNXC:RestoreArchiving 2026-12-02-14:07 (RUFU-564): THE IMPLICIT ARCHIVE EXCLUSION RESOLVES TOO.
      This was the last literal on the biggest read surface in the product. A board read with no column
      scope excluded the `archived` column by name, so on the built-in vocabulary a card sitting in the
      archive lane stayed off the live list — while on a board that renamed that lane the same card was
      returned as live work, and `deriveTaskLifecycle` (which resolves) called it archived on the same
      pass. The same read already resolved this vocabulary above (`historicalSentinels`), so this costs no
      extra workflow read; an unresolved or empty vocabulary keeps the literal, the documented degraded arm.

      FNXC:RestoreArchiving 2026-12-02-14:40 (RUFU-564): the resolved set travels on the IMPLICIT channel.
      Handing it to `excludeColumns` made an implicit exclusion look EXPLICIT, and the explicit channel is
      authoritative and unconditional by RUFU-583's contract — so `?includeDeleted=1` lost its tombstones
      again (4 failures in `task-list-lifecycle-projection.pg.test.ts` + `list-tasks-derive-optout.pg.test.ts`,
      each a forensic read that no longer saw the row it was asked for). `implicitExcludeColumns` carries the
      same lanes with the `OR deleted_at IS NOT NULL` relaxation; `excludeColumns` stays exactly what the
      caller named, so an explicit lane list still wins.
      */
      excludeColumn: implicitArchiveExclusion && !resolvedArchiveExclusion ? "archived" : undefined,
      implicitExcludeColumns: resolvedArchiveExclusion ? [...resolvedArchiveExclusion] : undefined,
      excludeColumns: options?.excludeColumns,
      nodeScope: options?.nodeScope,
      sort: options?.sort,
      afterCreatedAt: options?.afterCreatedAt,
      afterId: options?.afterId,
      afterQueueKey: options?.afterQueueKey,
      afterIntakeKey: options?.afterIntakeKey,
      afterAttentionKey: options?.afterAttentionKey,
      attentionReviewScope: options?.attentionReviewScope,
      ...(boundedMergedPrefix !== undefined
        ? { limit: boundedMergedPrefix, offset: 0 }
        : sqlPaginated
          ? { limit: paginationLimit, offset: paginationOffset }
          : {}),
    });
    const now = Date.now();
    /*
    FNXC:ListTasksDeriveOptOut 2026-09-08-20:58 (RUFU-201):
    Every pass-level input below existed only to feed the per-row derivation block. An opted-out
    consumer receives `null` and none of them runs: no settings read, no merge-queue set, no IR
    cache, no selection prefetch, no page-local column map.
    */
    /*
    FNXC:ListTasksDeriveOptOut 2026-09-09-15:13 (merge origin/main f59f9ead92 -> main):
    upstream's per-pass prelude (settings, merge-queue set, selection + IR prefetch, staleness thresholds) is
    the same block RUFU-201 extracted into `buildListDeriveFeed`, so it lives in that helper and stays behind
    the `deriveUiSignals` gate -- an opted-out caller runs none of it. upstream's `prefetchWorkflowIrs` /
    `definitionReadTally` additions were ported INTO the helper instead of re-inlined here, otherwise the
    caller-owned IR cache and definition tally would silently stop working.
    */
    const deriveFeed = deriveUiSignals
      ? await buildListDeriveFeed(store, filteredRows, options)
      : null;
    /* FNXC:BoardCostBadge 2026-11-07-13:55 (RUFU-871): resolved ONCE for the pass, before the
       per-row map, so a board feed never pays a settings lookup per card. Hoisted above the query by
       RUFU-902 (see `boardCostVisible` above); the value and the once-per-pass rule are unchanged. */
    /*
    FNXC:TaskLogSideTable 2026-11-01-19:25 (RUFU-312):
    A page whose rows were read without the log column still has to answer the log-derived signals (the stall
    badge, `timedExecutionMs`). RUFU-615 made those answerable from a per-row envelope; the cutover moved
    where that envelope lives. This is ONE primary-key-range statement for the whole page — never one per
    card, which is the N+1 this task's Step 3 refuses — and it is skipped entirely when the page loaded the
    log itself, because then the derivation reads the data and no cache is consulted.
    */
    const logFreeRowIds = filteredRows.filter((row) => row.log === undefined).map((row) => String(row.id));
    const logRollups = logFreeRowIds.length > 0
      ? await readTaskLogRollups(store.asyncLayer!.db, taskLogProjectId(store.asyncLayer!), logFreeRowIds)
      : null;
    /*
    FNXC:TaskLogProjections 2026-11-20-16:41 (RUFU-636):
    One envelope pick per log-free row, decided BEFORE any card is derived from it. The pick used to live
    inside the per-row map, and that placement is exactly why the sufficiency proof RUFU-615 shipped had no
    reader: the gate must see the whole page's answer situation before it can spend its one statement, and a
    row whose envelope is picked twice is a row that can be gated one way and served another. The per-row
    block below reads from this map instead of picking again.
    */
    const logFreeEnvelopePicks = new Map<string, PickedTaskLogEnvelope>();
    for (const row of filteredRows) {
      if (row.log !== undefined) continue;
      logFreeEnvelopePicks.set(String(row.id), pickTaskLogEnvelope({
        rollup: logRollups?.get(String(row.id)),
        legacyProjectionAt: row.logProjectionAt as string | null | undefined,
        legacyTimingTotalMs: typeof row.timingTotalMs === "number" ? row.timingTotalMs : null,
        legacyLogRecent: parseTaskLogRecent(row.logRecent),
      }));
    }
    /*
    FNXC:TaskLogProjections 2026-11-20-16:41 (RUFU-636):
    THE SUFFICIENCY GATE, consulted where `logLoaded` is decided — the place that today silently loses
    History to a 2 KB window. It costs zero statements when every log-free row's envelope proves its
    window and ONE horizon-bounded `task_log_entries` statement when some do not. Behind the derive gate it
    runs only because a row that derives no badge has no badge to repair, so the derive:false contract (zero
    derivations, and no extra read either) is unchanged.
    */
    const logFreeHistory = deriveFeed === null
      ? LOG_FREE_GATE_NOTHING
      : await gateLogFreeEnvelopeRows(store, now, deriveFeed.settings.inReviewStalledThresholdMs, logFreeEnvelopePicks);
    /*
    FNXC:TaskLogSideTable 2026-11-01-19:45 (RUFU-312):
    A page that DID load the `log` column gets the merged view too, because a reader cannot tell which half of
    a card's History it is missing.

    FNXC:TaskLogSideTable 2026-11-01-21:52 (RUFU-312 code-review P0):
    The fetch bound is each row's OWN newest legacy entry, never one page-wide watermark. The first version
    took the maximum across the page, so any card whose array was older than somebody else's had every side
    entry between the two filtered out in SQL — and those are exactly the entries that exist only in the side
    table after a pure append, because a pure append no longer touches the array. The steady-state shape
    (one card takes a compound write, its neighbour only appends) therefore hid the appending card's newest
    History lines from `Task.log`, and with them every consumer that greps markers off it
    (`hasAutoHealableVerificationBufferFailure`, `surfacing-sweeps` alreadySurfaced, the reflection and
    triage marker reads), while the same card's stall badge came from the rollup lane — two answers, one card.

    A row with an empty array gets no bound at all (every card created after the cutover is in that shape and
    needs its full newest-`cap` set); `readTaskLogEntriesBatch` still serves the whole page in one statement.
    */
    const logLoadedRows = filteredRows.filter((row) => row.log !== undefined);
    const logMergeBounds = new Map<string, string | null>();
    for (const row of logLoadedRows) {
      logMergeBounds.set(String(row.id), latestEntryTimestamp(
        Array.isArray(row.log) ? (row.log as TaskLogEntry[]) : [],
      ) ?? null);
    }
    const logEntriesByTask = logLoadedRows.length > 0
      ? await readTaskLogEntriesBatch(store.asyncLayer!.db, taskLogProjectId(store.asyncLayer!), logLoadedRows.map((row) => String(row.id)), { bounds: logMergeBounds })
      : null;
    const tasks = await Promise.all(filteredRows.map(async (pgRow) => {
      const row = store.pgRowToTaskRow(pgRow);
      const task = store.rowToTask(row);
      /*
      FNXC:TaskLogProjections 2026-10-10-19:13 (RUFU-615):
      Whether THIS row carried the column is what decides which path answers the log-derived signals —
      not an option flag, because the projection gate above already resolved the flag into a SELECT.
      `pgRowToTaskRow` hydrates an absent `log` to `[]`, which is otherwise indistinguishable from an
      empty history, so the check runs on the RAW row before mapping.

      With the column loaded, the log path below runs unchanged and byte-identical: the projection is
      never preferred over the data it was derived from. Equality of the two paths is asserted in tests
      (`task-log-projections.pg.test.ts`), never paid for on the hot read path.
      */
      const logLoaded = pgRow.log !== undefined;
      if (logLoaded) {
        const legacyLog = Array.isArray(pgRow.log) ? (pgRow.log as TaskLogEntry[]) : [];
        task.log = mergeTaskLogViews(legacyLog, logEntriesByTask?.get(String(pgRow.id)) ?? []);
      }
      /*
      FNXC:TaskLogSideTable 2026-11-01-19:25 (RUFU-312):
      Two authors can now have written a card's envelope: a compound write that rewrote the `log` column
      authored the row's own pair and stamped `log_projection_at`, while any pure append authored the rollup
      and stamped nothing on the row. Whichever author is newer wins — see `pickTaskLogEnvelope`. Preferring
      one lane unconditionally is how a stall badge silently regresses after an unrelated status change, so
      the choice is made from the two stamps, exactly as RUFU-615's rule prefers data over its cache when the
      data is present.
      */
      const envelope = logLoaded ? null : logFreeEnvelopePicks.get(String(pgRow.id)) ?? null;
      const logProjections = logLoaded ? null : envelope?.logRecent ?? null;
      const timingTotalMs = logLoaded || !envelope
        ? (typeof pgRow.timingTotalMs === "number" ? pgRow.timingTotalMs : 0)
        : (envelope.timingTotalMs ?? 0);
      if (deriveFeed === null) {
        /*
        FNXC:ListTasksDeriveOptOut 2026-09-08-20:58 (RUFU-201):
        Parse-only row. No derivation runs, so every derived badge stays undefined by construction
        rather than by being reset — the cheapest proof that an opted-out caller cannot be silently
        served a stale signal, and the contract the zero-derivation-count regression test pins.
        */
        if (effectiveExcludeLog) task.log = [];
        return finalizeSlimListTask(store, task, slim, stepsDeclared);
      }
      const {
        settings,
        mergeQueuedTaskIds,
        listPassIrCache,
        listPassSelectionCache,
        localColumnByTaskId,
        staleThresholds,
      } = deriveFeed;
      const isMergeQueued = mergeQueuedTaskIds.has(task.id);
      /*
      FNXC:TaskLogProjections 2026-11-20-16:41 (RUFU-636):
      THE GATE'S CONSUMER. A log-free row whose bounded re-read passed all four ground-truth proofs is
      derived from THAT History, through the same log-based arithmetic a log-loaded read runs — so a repaired
      card answers the way the data answers rather than the way a cache guesses, and the acceptance test can
      therefore compare a repaired card against a log-loaded read of the same card instead of against an
      expectation invented here. `logLoaded` above still names the raw-row fact (did the SELECT carry the
      column) and is never overwritten by this outcome; what changes per row is which log the BADGES may
      read. The served row is never widened: `task.log` keeps the hydrated `[]` the payload always carried
      and the fetched entries live only in this derivation-only view, so no read shape, byte budget, or
      `timedExecutionMs` figure moves. The view is a shallow copy for exactly that reason and is stored
      nowhere.
      */
      const repairedHistory = logFreeHistory.repaired.get(String(pgRow.id));
      const badgeSourceTask = repairedHistory ? { ...task, log: repairedHistory } : task;
      const badgeLogLoaded = repairedHistory !== undefined || logLoaded;
      const badgeProjections = repairedHistory ? null : logProjections;
      /*
      FNXC:WorkflowLifecycle 2026-07-05-15:40:
      In-review merge/review agents stream progress to agent-log JSONL without
      necessarily mutating the task row. Treat fresh agent-log writes as active
      ownership for stall-badge hydration so the board does not show
      Stalled/Merge stalled while a merger is visibly making progress. Restores
      main's FNXC:WorkflowLifecycle 2026-07-01-23:27 behavior, which the
      PostgreSQL cutover's store split predated.
      */
      const reviewColumnsForRow = await resolveReviewColumnsForTask(store, task.id, listPassIrCache, listPassSelectionCache, options?.definitionReadTally);
      // FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174): resolved once per row, consumed by BOTH
      // ageStaleness (which had it inline) and the stall derivation below — same cache, one answer.
      const rowLifecycle = await resolveTaskLifecycleColumns(store, task.id, listPassIrCache, listPassSelectionCache);
      const hasFreshAgentLogActivity = hasFreshAgentLogActivitySinceTaskUpdate(store, task, now, reviewColumnsForRow);
      const executingTaskIds = hasFreshAgentLogActivity ? new Set<string>([task.id]) : undefined;
      task.inReviewStall = isMergeQueued ? undefined : getInReviewStallReason(task, {
        now,
        reviewColumns: reviewColumnsForRow,
        requiredPreMergeStepIds: isMergeQueued ? undefined : await resolveStallGateIdsForTask(store, task, listPassIrCache, listPassSelectionCache),
        executingTaskIds,
        autoMerge: allowsAutoMergeProcessing(task, settings),
        engineActiveSinceMs: settings.engineActiveSinceMs,
        engineActivationGraceMs: settings.engineActivationGraceMs,
        /* FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052): measured merge-lane liveness; the
           read side's pending answer is the isMergeQueued suppression wrapping this call. */
        mergeAgentLastActivityMs: getMergeAgentLastActivityMsForStall(store, task),
      });
      task.stalePausedReview = getStalePausedReviewSignal(task, {
        now,
        thresholdMs: settings.stalePausedReviewThresholdMs,
        reviewColumns: reviewColumnsForRow,
        engineActiveSinceMs: settings.engineActiveSinceMs,
        engineActivationGraceMs: settings.engineActivationGraceMs,
      } satisfies StalePausedReviewContext);
      task.inReviewStalled = isMergeQueued ? undefined : getInReviewStalledSignal(badgeSourceTask, {
        now,
        executingTaskIds,
        reviewColumns: reviewColumnsForRow,
        thresholdMs: settings.inReviewStalledThresholdMs,
        autoMerge: allowsAutoMergeProcessing(task, settings),
        engineActiveSinceMs: settings.engineActiveSinceMs,
        engineActivationGraceMs: settings.engineActivationGraceMs,
        logLoaded: badgeLogLoaded,
        projection: badgeProjections,
      } satisfies InReviewStalledContext);
      task.stalePausedTodo = getStalePausedTodoSignal(task, {
        now,
        thresholdMs: settings.stalePausedTodoThresholdMs,
        // Paused-only (the signal is a no-op otherwise), sharing the list-pass
        // IR cache so one workflow is read once per pass, not once per card.
        holdColumn:
          task.paused === true ? await resolveHoldColumnForTask(store, task.id, listPassIrCache, listPassSelectionCache) : undefined,
        engineActiveSinceMs: settings.engineActiveSinceMs,
        engineActivationGraceMs: settings.engineActivationGraceMs,
      });
      /*
      FNXC:SqliteDualPathCleanup 2026-07-26-15:00:
      Guard age-staleness: invalid threshold pairs throw RangeError — swallow so one bad setting cannot 500 the whole board list.
      */
      try {
        /*
        FNXC:WorkflowResolvedColumns 2026-07-30-08:10 (fleet phase):
        Resolved through the SAME per-pass `listPassIrCache` the hold-column read above already uses, so
        one workflow is read once per pass rather than once per card.

        Cost stated: the hold-column read is conditional on `task.paused`, this one is not, because the
        lanes it needs are exactly what decides whether the signal applies at all — there is no cheaper
        gate available ahead of it. With the cache that is a struct build per card, not an IR read.
        */
        task.ageStaleness = getTaskAgeStalenessSignal(task, {
          now,
          thresholds: staleThresholds,
          engineActiveSinceMs: settings.engineActiveSinceMs,
          engineActivationGraceMs: settings.engineActivationGraceMs,
          lifecycle: rowLifecycle,
        });
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
        task.ageStaleness = undefined;
      }
      task.stalledReview = isMergeQueued || hasFreshAgentLogActivity ? undefined : detectStalledReview(badgeSourceTask, { now, reviewColumns: reviewColumnsForRow, logLoaded: badgeLogLoaded, projection: badgeProjections });
      task.retrySummary = computeRetrySummary(task);
      /* FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174): parity with getTaskImpl above — same
         helper, same inputs, same suppression rule (merge-queued OR fresh agent-log activity),
         so the slim board row carries the identical reason the detail read shows. */
      /* FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577): the options object is hoisted so the
         parse-failure branch of finalizeSlimListTask below can RE-RUN this same derivation with these
         same per-pass inputs and this site's own suppression, instead of moving the evaluation point. */
      const rowStallOptions = {
        now,
        settings,
        suppressed: isMergeQueued || hasFreshAgentLogActivity,
        /* FNXC:MergeWindowPhase 2026-12-09-17:58 (RUFU-1392): queue membership threaded for the phase arm. */
        mergeQueued: isMergeQueued,
        reviewColumns: reviewColumnsForRow,
        lifecycle: rowLifecycle,
        irCache: listPassIrCache,
        selectionCache: listPassSelectionCache,
        localColumnByTaskId,
      };
      task.stallReason = await hydrateTaskStallReason(store, task, rowStallOptions);
      /* FNXC:ReviewLaneBypass 2026-09-03-13:15 (RUFU-179): board-feed capability hydration. Derived
         BEFORE the slim strip below — the slim SQL projection still selects `workflow_step_results`
         (only `log` is dropped), so the derivation sees the same real results the full read does,
         and the capability reaches the slim board row the context menu renders from. */
      applyReviewBypassDecision(task, await resolveReviewBypassForTask(store, task, listPassIrCache, listPassSelectionCache));
      /* FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4): the board row the context menu
         and the mobile drawer render from carries the refusal, so neither can offer the destructive Retry. */
      task.retryRefusal = await resolveRetryRefusalForTask(store, task, task.reviewBypass, listPassIrCache, listPassSelectionCache);
      if (slim) {
        /*
        FNXC:TaskLogProjections 2026-10-10-19:13 (RUFU-615):
        `timedExecutionMs` is the only figure that summed the WHOLE log, which is why `timing_total_ms`
        is unwindowed and maintained per write. When the column was loaded the same exported function
        still runs over it; when it was not, the stored sum answers with the identical arithmetic.
        */
        task.timedExecutionMs = logLoaded ? store.computeTimedExecutionMs(task.log) : timingTotalMs;
        task.log = [];
      }
      if (options?.compactBoardFeed) compactBoardFeedRow(task, { includeTokenUsage: boardCostVisible });
      /*
      FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577): the deriving pass threads its stall context
      into the shared tail, so a parse failure on this row re-derives the chip with the SAME inputs and
      the SAME suppression; the opted-out caller at the `deriveFeed === null` branch passes nothing and
      keeps its no-derived-badge shape byte-identically.
      */
      return finalizeSlimListTask(store, task, slim, stepsDeclared, rowStallOptions);
    }));
    // Sort by createdAt, then by numeric ID suffix for tie-breaking
    /*
    FNXC:PostgresArchiveReadPerformance 2026-07-14-17:50:
    A global page ending at K can only contain rows from each source's first K entries. Bound both SQL reads to K, then apply live-ID authority and the exact shared comparator before slicing. Unbounded callers retain the complete-result contract.
    */
    /* FNXC:TaskQueueOrder 2026-09-17-12:07: every SQL-ordered mode is already final; only the
       default created-ascending merge below needs the cold-storage composition pass.
       FNXC:BoardOrdering 2026-11-13-09:30: `attention-order` joins that list because it is one of the
       SQL-final orders. Omitting it here would not merely skip the cold-storage pass — the read would
       fall into the merge-and-resort branch below, whose comparator re-sorts the page by creation and
       would quietly undo the attention ranking the database just applied. */
    if (!includeColdStorage && (
      options?.sort === "completion-desc"
      || options?.sort === "completion-date-desc"
      || options?.sort === "queue-order"
      || options?.sort === "intake-desc"
      || options?.sort === "attention-order"
    )) return tasks;
    const archiveEntries = includeColdStorage
      ? boundedMergedPrefix !== undefined
        ? await listArchivedTasksByCreatedOrder(layer.db, boundedMergedPrefix, layer.projectId)
        : await listArchivedTaskEntries(layer.db, layer.projectId)
      : [];
    const archivedTasks = archiveEntries.map((entry) => store.archiveEntryToTask(entry, slim));
    // Match the legacy merge invariant: a forensic live row is authoritative
    // when the same id also has an archive snapshot.
    const sorted = mergePrimaryById(tasks, archivedTasks).sort((a, b) => {
      const cmp = a.createdAt.localeCompare(b.createdAt);
      if (cmp !== 0) return cmp;
      const aNum = parseInt(a.id.slice(a.id.lastIndexOf("-") + 1), 10) || 0;
      const bNum = parseInt(b.id.slice(b.id.lastIndexOf("-") + 1), 10) || 0;
      return aNum - bNum;
    });
    // Active-only pages were already bounded in SQL. Merged pages are sliced
    // here after composition so cold-storage rows share the same cursor.
    if (!includeColdStorage) return sorted;
    if (paginationLimit === undefined) return sorted.slice(paginationOffset);
    return sorted.slice(paginationOffset, paginationOffset + paginationLimit);
}

export interface TaskListPage {
  tasks: Task[];
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
}

interface TaskListCursor {
  createdAt: string;
  id: string;
  query?: string;
  /** Canonical lane scope this page was cut for, so a cursor cannot cross columns. */
  lanes?: string;
  /** FNXC:NodeScopedBoardPushdown 2026-12-14-11:40: the node scope this page was cut for. */
  nodeScope?: string;
}

function decodeTaskListCursor(value: string): TaskListCursor {
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")); }
  catch { throw new TypeError("Invalid task list cursor"); }
  const cursor = parsed as { createdAt?: unknown; id?: unknown; query?: unknown; lanes?: unknown; nodeScope?: unknown } | null;
  if (!cursor || typeof cursor.createdAt !== "string" || Number.isNaN(Date.parse(cursor.createdAt)) || typeof cursor.id !== "string" || !cursor.id) {
    throw new TypeError("Invalid task list cursor");
  }
  if (cursor.query !== undefined && typeof cursor.query !== "string") {
    throw new TypeError("Invalid task list cursor");
  }
  if (cursor.lanes !== undefined && typeof cursor.lanes !== "string") {
    throw new TypeError("Invalid task list cursor");
  }
  if (cursor.nodeScope !== undefined && typeof cursor.nodeScope !== "string") {
    throw new TypeError("Invalid task list cursor");
  }
  return {
    createdAt: cursor.createdAt,
    id: cursor.id,
    ...(typeof cursor.query === "string" ? { query: cursor.query } : {}),
    ...(typeof cursor.lanes === "string" && cursor.lanes ? { lanes: cursor.lanes } : {}),
    ...(typeof cursor.nodeScope === "string" && cursor.nodeScope ? { nodeScope: cursor.nodeScope } : {}),
  };
}

const MAX_TASK_LIST_LANES = 20;
const TASK_LIST_LANE_SCOPE_ERROR = "Invalid task list lane scope";

/**
 * FNXC:BoardLanePagination 2026-09-10-19:26:
 * A Board column must be able to page its own lane with a small page, so a page request can name
 * the lane ids it wants. One canonical signature (deduped, sorted, comma-joined) is used for both
 * the SQL scope and the cursor payload, because two spellings of the same lane set must not be
 * able to continue each other's page. RUFU-214.
 */
function normalizeTaskListLaneScope(columns?: readonly string[]): string | undefined {
  if (!columns || columns.length === 0) return undefined;
  const lanes = [...new Set(columns.map((column) => column.trim()).filter(Boolean))].sort();
  if (lanes.length === 0 || lanes.length > MAX_TASK_LIST_LANES) throw new TypeError(TASK_LIST_LANE_SCOPE_ERROR);
  return lanes.join(",");
}

/*
FNXC:TaskSearchPagination 2026-09-17-08:46:
FN-497: the header task search must present the most recently created match first, so the text lane orders by `created_at DESC, id DESC`.
The order and the keyset continuation predicate are ONE invariant: inverting only one of them makes pagination skip or repeat rows silently.
These two helpers are exported so the pair can be proven by rendering SQL without a database.
Board table pagination (the no-query branch) deliberately stays ascending and must not use them.
*/
export function buildTaskSearchPageOrder() {
  return [desc(schema.project.tasks.createdAt), desc(schema.project.tasks.id)] as const;
}

export function buildTaskSearchPageCursorPredicate(cursor?: { createdAt: string; id: string }) {
  if (!cursor) return undefined;
  return or(
    lt(schema.project.tasks.createdAt, cursor.createdAt),
    and(eq(schema.project.tasks.createdAt, cursor.createdAt), lt(schema.project.tasks.id, cursor.id)),
  );
}

/*
FNXC:TaskListPagination 2026-09-07-16:03:
Board task pages exclude completion history before the SQL limit and continue with an exclusive createdAt/id tuple. The exact count is independent of the page, while page hydration and workflow enrichment are paid only for returned rows.
*/
/*
FNXC:BoardFeedCompaction 2026-09-17-14:49:
GET /tasks/page is the Board and search feed. Board rows render step identity/status only —
workflow badges, progress bars, and the TaskCard memo comparator — never reviewer bodies. The
measured Done lane was 912 KB for 50 cards: `workflowStepResults` bodies (`output` 51 % of the
field, `priorAttempts` 23 %, `notes` 17 %, `findings` 6 %) plus the never-rendered `summary`
column carried ~61 % of those bytes. The full bodies remain one cheap hop away — the detail
modal fetches them per-open via GET /tasks/:id and GET /tasks/:id/workflow-results — so the
lane payload stops re-shipping them on every board poll. Call this AFTER row-level derivations
(stalledReview, retrySummary, reviewBypass): `computeRetrySummary` reads `priorAttempts`, so
the derived badge must see the history before the feed drops it. Identity/timing/status fields
stay so the client memo comparator and badges reconcile exactly as before.
*/
type BoardStepResult = NonNullable<Task["workflowStepResults"]>[number];

function compactBoardStepResult(result: BoardStepResult): BoardStepResult {
  if (result.output === undefined && result.notes === undefined && result.findings === undefined && result.priorAttempts === undefined) {
    return result;
  }
  const { output: _output, notes: _notes, findings: _findings, priorAttempts: _priorAttempts, ...carried } = result;
  return carried;
}

/*
FNXC:BoardPayloadBudget 2026-11-07-13:55 (RUFU-871):
Byte census of the measured board payload (authenticated `GET /api/tasks/page?limit=100` =
18.4 s / 2 214 940 B) put 83 % of the first download in bodies a board row never renders:
`description` 816 kB (40 %), `comments` 571 kB (28 %), `sourceMetadata` 317 kB (15.5 %),
`stepReports` 84 kB, `tokenUsage` 47 kB, `retrySummary` 22 kB, `recommendations` 10 kB,
`steeringComments` 10 kB. A `TaskCard` renders none of them: the spec body only seeds the
inline editor, the comment / steering / step-report / recommendation bodies live in
detail-modal tabs that issue their own reads (`fetchTaskComments`, `fetchTaskDetail`,
`fetchTaskRecommendations`), and `retrySummary` renders only its `total` badge.

`description` stays a BOUNDED PREVIEW rather than a drop or a silent truncation. `TaskCard`
seeds its inline editor from `task.description` and re-seeds on prop change, so a card
holding a cut-off spec would save the cut-off value straight back and destroy the real body.
The list row therefore carries at most `BOARD_DESCRIPTION_PREVIEW_CHARS` characters plus
`descriptionTruncated: true`; the editor fetches the full body from `GET /tasks/:id` and will
not let a save through until that read landed.

`tokenUsage` ships only when the RESOLVED project setting `showCostBadgeOnCards` is on —
its one board consumer is the opt-in spend chip at `TaskCard`'s `cardCost`.
*/

/** Hard ceiling on the spec text a board row may carry. 400 chars ~ 1.2 kB worst case per card. */
export const BOARD_DESCRIPTION_PREVIEW_CHARS = 400;

/*
FNXC:BoardSourceMetadataAllowlist 2026-11-07-13:55 (RUFU-871):
`sourceMetadata` is an unbounded write-side junk drawer (15.5 % of the measured board
payload), so the board feed keeps an allowlist instead of the whole blob. Every key below has
a named board-side reader: badge/label text (`agentName`, `issueUrl`), duplicate/revert
provenance the card links to (`nearDuplicateOf`, `nearDuplicateDismissed`, `duplicateSource`,
`revertOf`, `revertedAt`, `restoredAt`), cross-project handoff labels (`handoffFrom`,
`transferredTo`), the RUFU-393 WIP-admission episode (`wipAdmissionStall`), and
`fusionBranchContext`, which `packages/core/src/task-store/branch-context.ts` turns into
`Task.branchContext` for the foreach branch row. Two of these have NO dashboard reader today:
`handoffFrom` (a core handoff metadata key, `HANDOFF_FROM_METADATA_KEY`) and
`wipAdmissionStall` (the stall chip derives from `Task.stallReason`, computed in the store, not
from this key). They are carried because the board allowlist names them; removing them is its
own decision, not a side effect of this projection. Every other key is engine bookkeeping and
is never rendered from a list row; the full blob stays on `GET /tasks/:id`.

FNXC:BoardFeedProjection 2026-11-08-18:52 (RUFU-902):
Definition moved to `postgres/board-feed.ts`, which is where the SAME allowlist is now also spelled
as a PostgreSQL expression. A second copy here would let the compaction allowlist and the SQL
allowlist drift, and the two must agree row-for-row or a card's chip depends on which path read it.
Re-exported so `board-feed-payload-projection.test.ts` and every other importer keeps the old path.
*/
export { BOARD_SOURCE_METADATA_KEYS } from "../postgres/board-feed.js";

/**
 * Exported because RUFU-902's PostgreSQL key-allowlist projection must be proven equal to THIS
 * function row-for-row, not to a copy of it. See `postgres/__tests__/board-feed.test.ts`.
 */
export function projectBoardSourceMetadata(sourceMetadata: Task["sourceMetadata"]): Task["sourceMetadata"] {
  if (!sourceMetadata || typeof sourceMetadata !== "object") return sourceMetadata;
  const projected: Record<string, unknown> = {};
  for (const key of BOARD_SOURCE_METADATA_KEYS) {
    if (Object.prototype.hasOwnProperty.call(sourceMetadata, key)) projected[key] = sourceMetadata[key];
  }
  return projected;
}

/*
FNXC:BoardCostBadge 2026-11-07-13:55 (RUFU-871):
One resolved-setting read per list pass, never per card: `getSettingsFast` answers from the
store's merged settings cache, so the decision costs one lookup against the 47 kB it saves on
the default (`showCostBadgeOnCards: false`) board feed. A store that cannot answer keeps the
field, because a missing spend chip is a visible regression and a missing setting is not.
*/
export async function resolveBoardFeedCostVisibility(store: TaskStore): Promise<boolean> {
  try {
    const settings = await store.getSettingsFast();
    return settings.showCostBadgeOnCards === true;
  } catch {
    return true;
  }
}

export function compactBoardFeedRow(task: Task, options?: { includeTokenUsage?: boolean }): void {
  task.workflowStepResults = (task.workflowStepResults ?? []).map(compactBoardStepResult);
  task.summary = undefined;
  const description = typeof task.description === "string" ? task.description : "";
  if (description.length > BOARD_DESCRIPTION_PREVIEW_CHARS) {
    task.description = description.slice(0, BOARD_DESCRIPTION_PREVIEW_CHARS);
    task.descriptionTruncated = true;
  }
  task.comments = undefined;
  task.steeringComments = undefined;
  task.stepReports = undefined;
  task.recommendations = undefined;
  /* The board retry badge renders `total` alone; the twelve sub-counts are detail-modal
     figures and 22 kB of the measured feed. */
  if (task.retrySummary) task.retrySummary = { total: task.retrySummary.total };
  task.sourceMetadata = projectBoardSourceMetadata(task.sourceMetadata);
  if (options?.includeTokenUsage === false) task.tokenUsage = undefined;
}

export async function listCurrentTasksPageImpl(store: TaskStore, options: { limit?: number; cursor?: string; query?: string; columns?: readonly string[]; nodeScope?: string } = {}): Promise<TaskListPage> {
  const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 100) || 100));
  const cursor = options.cursor ? decodeTaskListCursor(options.cursor) : undefined;
  const query = options.query?.trim();
  if (cursor && (cursor.query ?? undefined) !== (query || undefined)) throw new TypeError("Invalid task list cursor");
  /*
  FNXC:NodeScopedBoardPushdown 2026-12-14-11:40:
  A cursor minted for one node scope must not resume another scope's page — the same guard `query`
  and `lanes` already carry. An older cursor with no nodeScope replays only against an unscoped page.
  */
  if (cursor && (cursor.nodeScope ?? undefined) !== (options.nodeScope || undefined)) throw new TypeError("Invalid task list cursor");
  /*
  FNXC:BoardLanePagination 2026-09-10-19:26:
  Search spans lanes, so a searched page carries no lane scope and a lane-scoped cursor is refused
  once a query appears — continuing a 20-row column page into a search result set would skip rows
  the search ranked differently. RUFU-214.
  */
  const laneScope = query ? undefined : normalizeTaskListLaneScope(options.columns);
  if (cursor && (cursor.lanes ?? undefined) !== laneScope) throw new TypeError("Invalid task list cursor");
  const layer = store.asyncLayer;
  if (!layer) throw new Error("Task pagination requires the async task backend");

  /*
  FNXC:TaskSearchPagination 2026-09-07-17:38:
  Dashboard search uses a project-scoped createdAt/id keyset and applies the full-text predicate before LIMIT. The query is embedded in the opaque cursor so a cursor from another search scope is rejected rather than silently skipping matches after a filter change.
  */
  /*
  FNXC:BoardReadProjection 2026-11-01-21:55 (RUFU-312):
  The searched page now selects the same column set the board page does. It used to be a bare
  `getTableColumns(tasks)`, i.e. every column including `log` — the one column the searched page could not
  render, since `hydrateSearchTaskRows` strips it for `slim` on the way out. The page is also the endpoint a
  user types into, so it ran on every keystroke: `log` was 42.7% of live-row bytes and, after RUFU-312 step 1,
  an append no longer even lands there. `searchVector` is dropped by the same projection (nothing addresses
  it), and the derived figures that `log` used to feed are answered by their authored envelope below.
  */
  /*
  FNXC:TaskSearchMembership 2026-11-01-22:20 (RUFU-312):
  The searched page now asks the SAME membership question as `searchTasks` does — the FTS arm ORed with the
  literal ILIKE arm — instead of `searchVector @@ tsquery` on its own. The two endpoints disagreed on what a
  search hit is: `buildTaskSearchPredicate` deliberately keeps a case-insensitive substring arm because
  tokenization erases the punctuation a user actually types (a task id like `RUFU-312`, a filename like
  `.txt`), and this page had no such arm. So typing a card's own id into the board search box returned zero
  rows on `/tasks/page` while the same words in `searchTasks` found it — a one-sided defect, invisible to any
  test that only exercised the other endpoint. Membership is now identical on both paths; only the ranking
  stays specific to each.
  */
  if (query) {
    const membershipPredicate = buildTaskSearchPredicate(query);
    if (!membershipPredicate) return { tasks: [], total: 0, hasMore: false, nextCursor: null };
    /*
    FNXC:BoardReadProjection 2026-11-18-04:55 (RUFU-479):
    The searched arm now asks the SAME column question as the board arm. It used to send the whole
    `TASK_SLIM_PROJECTION` and let `hydrateSearchTaskRows(..., compactBoardFeed: true)` throw `summary`,
    `comments`, `steeringComments`, the step bodies and the non-allowlisted `sourceMetadata` keys away
    after the driver had already built them — which is the exact shape of cost this card exists to remove
    (live measurement: 410 024 B of `summary` and 46 038 B of comments transferred per 100-card page, all
    of it discarded before the response). Searching is the hotter of the two arms — it runs per keystroke —
    so leaving it wide would have moved the disagreement instead of closing it.

    `resolveBoardFeedProjection` narrows `TASK_SLIM_PROJECTION` only, never inventing a column, and
    `board-feed.test.ts` proves the projected row hydrates to the identical `Task` once compaction runs.
    The spend-chip decision is resolved once per pass here (the settings read is the store's merged
    cache, no row read) because the badge columns are now dropped in the SELECT rather than after
    hydration; `hydrateSearchTaskRows` makes the same `showCostBadgeOnCards` decision from that same
    cached read, so the two cannot disagree about the shape they are each producing.
    */
    const searchBoardFeed = isBoardFeedProjectionEnabled();
    const searchProjection = searchBoardFeed
      ? resolveBoardFeedProjection(TASK_SLIM_PROJECTION, { includeTokenUsage: await resolveBoardFeedCostVisibility(store) })
      : { ...TASK_SLIM_PROJECTION };
    /*
    FNXC:ForkedProductLine 2026-11-21-21:21 (RUFU-564):
    Resolved ONCE here and threaded into both search paths, exactly as upstream's call site did.
    `resolveArchivedLanes` returns undefined on an unreadable workflow list and `liveSearchPredicate`
    then falls back to the legacy id, so one failed vocabulary read costs neither the page nor the
    exclusion — but two resolutions would pay two reads for one answer and could disagree mid-page.
    */
    const searchArchivedLanes = await resolveArchivedLanes(store, { memo: "epoch-bound" });
    /*
    FNXC:NodeScopedBoardPushdown 2026-12-14-11:40:
    The searched arm gets the SAME node predicate as the board arm — searching "RUFU-1442" under a
    worker-node selection must find it exactly when the operator pinned it there, and never find it
    when it belongs to another node's responsible set.
    */
    const searchNodeScope = buildNodeScopePredicate(options.nodeScope);
    const searchPredicate = and(
      membershipPredicate,
      searchNodeScope,
      liveSearchPredicate(false, layer.projectId, searchArchivedLanes),
      buildTaskSearchPageCursorPredicate(cursor),
    );
    const totalPredicate = and(
      membershipPredicate,
      searchNodeScope,
      liveSearchPredicate(false, layer.projectId, searchArchivedLanes),
    );
    const [countRows, pageRows] = await Promise.all([
      layer.db.select({ count: sql<number>`count(*)::int` }).from(schema.project.tasks).where(totalPredicate),
      layer.db.select({ ...searchProjection })
        .from(schema.project.tasks)
        .where(searchPredicate)
        .orderBy(...buildTaskSearchPageOrder())
        .limit(limit + 1),
    ]);
    const hasMore = pageRows.length > limit;
    const selectedRows = pageRows.slice(0, limit);
    const tasks = await hydrateSearchTaskRows(store, selectedRows, true, true, true);
    const last = tasks.at(-1);
    return {
      tasks,
      total: countRows[0]?.count ?? 0,
      hasMore,
      nextCursor: hasMore && last
        ? Buffer.from(JSON.stringify({ query, createdAt: last.createdAt, id: last.id, ...(options.nodeScope ? { nodeScope: options.nodeScope } : {}) }), "utf8").toString("base64url")
        : null,
    };
  }

  /*
  FNXC:BoardLanePagination 2026-09-10-19:26:
  With a lane scope the count and the page are both cut against exactly those columns, so a column's
  own total and `hasMore` describe that column instead of the whole board. The complete-lane lookup
  is skipped entirely: naming lanes makes it dead work on the hot board path. RUFU-214.
  */
  const laneColumns = laneScope ? laneScope.split(",") as ColumnId[] : undefined;
  const columnScope: { columns?: ColumnId[]; excludeColumns?: ColumnId[] } = laneColumns
    ? { columns: laneColumns }
    : { excludeColumns: [...await resolveProjectColumnsForRoles(store, ["complete"], { memo: "epoch-bound" })] as ColumnId[] };
  const [total, rows] = await Promise.all([
    countLiveTasks(layer, { ...columnScope, nodeScope: options.nodeScope }),
    store.listTasks({
      ...columnScope,
      nodeScope: options.nodeScope,
      includeArchived: false,
      slim: true,
      /*
      FNXC:TaskLogProjections 2026-10-10-20:01 (RUFU-615): the hot board feed drops `log` while still
      deriving. Before RUFU-615 this combination was a documented no-op — the five log-derived signals
      were computed FROM the column, so asking for badges and the drop together returned the whole
      column (31.4 MB of 73.6 MB of live-row bytes, measured). They are now read from
      `timing_total_ms` + `log_recent`, both written with the log they summarise, so the badges survive
      the drop. `task-log-projections.pg.test.ts` proves the five figures are deep-equal either way.
      */
      excludeLog: true,
      compactBoardFeed: true,
      limit: limit + 1,
      sort: "created-asc",
      startupMemo: false,
      afterCreatedAt: cursor?.createdAt,
      afterId: cursor?.id,
    }),
  ]);
  const hasMore = rows.length > limit;
  const tasks = rows.slice(0, limit);
  const last = tasks.at(-1);
  return {
    tasks,
    total,
    hasMore,
    nextCursor: hasMore && last
      ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, id: last.id, ...(laneScope ? { lanes: laneScope } : {}), ...(options.nodeScope ? { nodeScope: options.nodeScope } : {}) }), "utf8").toString("base64url")
      : null,
  };
}

/*
FNXC:TaskQueueOrder 2026-09-17-13:51:
BOARD LANES ARE PAGED IN THEIR OWN ORDER. The generic board page is selected by creation ascending,
so a boosted card — or a freshly captured Ideas card — that starts beyond the limit is simply not in
the page, and no amount of client sorting can bring it to the head. This reader selects ONE lane
scope with the same SQL order the lane renders in (`queue` = Boost then arrival, `intake` = newest
first), so the head of every visible lane is loaded even for a project with thousands of live cards.

The continuation is the server's own opaque keyset, bound to project, order and lane membership: a
cursor minted for another lane or another order would interleave two total orders and silently skip
or repeat rows, so it is rejected rather than replayed.
*/
export type TaskQueuePageOrder = "queue" | "intake" | "attention";

/*
The two traits `isReviewColumnRole` reads, and deliberately NOT `REVIEW_ROLES`, which also carries
`mergeOrchestration`. The client comparator gates its gate arm on exactly this predicate, so admitting
a third trait here would let SQL rank a lane's cards by their gate state while the comparator left them
idle: two halves of one ladder disagreeing, in the one direction that is forbidden.
*/
const ATTENTION_REVIEW_ROLES = ["mergeBlocker", "humanReview"] as const;

/*
Re-exported so `store.ts` can type `getTaskPresence`'s public return without importing the persistence
module directly, which is the layering every other read on this seam already keeps.
*/
export type { TaskPresenceRow } from "./async/async-persistence.js";

export interface TaskQueuePageOptions {
  /** The lane scope: one or more column ids that share this order. */
  columns: readonly string[];
  order?: TaskQueuePageOrder;
  limit?: number;
  cursor?: string;
  /*
  FNXC:BoardOrdering 2026-11-13-09:30:
  Whether the attention ladder may rank by a required pre-merge gate. Requesting it is a CLAIM, not an
  instruction: the server confirms it against its own lane vocabulary and refuses the arm for a lane it
  does not agree is a review lane. Refusing is the safe direction — the cards keep tier 6 instead of
  every backlog card with an empty step-result array floating to the top of a plain lane — so a wrong
  claim costs that lane its attention ranking and nothing else.

  The confirmation is also skipped when the claim is absent, which is the cost bound: the lane this card
  exists for (`todo`, 200+ idle cards) asks for attention with the claim off and pays no vocabulary read
  and no jsonb scan, while the one or two review lanes that can show a failed gate pay one.
  */
  reviewScope?: boolean;
  /*
  FNXC:NodeScopedBoardPushdown 2026-12-14-11:40:
  Restrict the lane head to one node's responsible set in SQL. The lane head is the board's SECOND
  task ingress: filtering its payload client-side (RUFU-1461's scopeQueueHeadAdditions) can only ever
  REMOVE rows, never ADD the node's cards that queue-order ranked beyond the page — which is exactly
  how a worker node with few, recently-created cards rendered an empty board. Encoded into the scope
  signature so a cursor can never cross node scopes.
  */
  nodeScope?: string;
}

type TaskQueueCursorPayload = {
  v: 1;
  projectId: string;
  order: TaskQueuePageOrder;
  scope: string;
  sequence: string;
  /** Present only for the attention order, which sorts by it and must resume on it. */
  tier?: number;
  createdAt: string;
  id: string;
};

function taskQueueScopeSignature(columns: readonly string[], reviewScope: boolean, nodeScope?: string): string {
  return [...new Set(columns)].sort().join("\u0000") + (reviewScope ? "\u0001review" : "") + (nodeScope ? `\u0002node:${nodeScope}` : "");
}

function decodeTaskQueueCursor(cursor: string, projectId: string, order: TaskQueuePageOrder, scope: string): TaskQueueCursorPayload {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<TaskQueueCursorPayload>;
    if (parsed.v !== 1 || parsed.projectId !== projectId || parsed.order !== order || parsed.scope !== scope
      || typeof parsed.id !== "string" || !parsed.id
      || typeof parsed.sequence !== "string" || !/^\d{1,32}$/.test(parsed.sequence)
      || typeof parsed.createdAt !== "string" || Number.isNaN(Date.parse(parsed.createdAt))
      /*
      FNXC:BoardOrdering 2026-11-13-09:30:
      The attention order's continuation needs the tier as well as the queue key: resuming a page that
      sorted by tier without naming which tier it stopped at would re-read or skip every row of that
      tier. A v1 cursor minted for `queue`/`intake` carries no tier and must keep working, so the field
      is required only for the order that reads it — and a cross-order replay was already rejected by the
      `order` check above, so a queue cursor can never be replayed as an attention one.
      */
      || (order === "attention" && (typeof parsed.tier !== "number" || !Number.isInteger(parsed.tier)
        || parsed.tier < 0 || parsed.tier > ATTENTION_TIER_IDLE))) {
      throw new Error("mismatch");
    }
    return parsed as TaskQueueCursorPayload;
  } catch {
    throw new TypeError("Invalid task queue cursor");
  }
}

/** Return one keyset page of a single board lane scope, ordered in SQL before the limit. */
export async function listTaskQueuePageImpl(store: TaskStore, options: TaskQueuePageOptions): Promise<TaskListPage> {
  const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 50) || 50));
  const order: TaskQueuePageOrder = options.order === "intake" || options.order === "attention" ? options.order : "queue";
  const columns = [...new Set(options.columns.filter((column) => typeof column === "string" && column.length > 0))];
  const layer = store.asyncLayer;
  if (!layer) throw new Error("Task pagination requires the async task backend");
  if (columns.length === 0) return { tasks: [], total: 0, hasMore: false, nextCursor: null };
  /*
  ALL-OR-NOTHING OVER THE LANE'S COLUMNS. A scope naming one review column and one plain column gets
  the gate OFF for both, because the ORDER BY is one expression for the whole page: switching it on for
  the review column would read the step arrays of the plain column's rows too, and rank them by a gate
  their own lane has not reached. The board's own fan-out names one column per request, so a mixed scope
  only arrives from a caller that chose it.
  */
  const gateClaimed = order === "attention" && options.reviewScope === true;
  /*
  FNXC:NodeScopedBoardPushdown 2026-12-14-11:40:
  The scope signature carries the node scope, so decodeTaskQueueCursor's existing scope mismatch
  check refuses a cross-scope replay for free — no second comparison to keep in step.
  */
  /*
  Resolved at most once per page, and only for a lane that CLAIMED the gate: the vocabulary walk reads
  every workflow definition in the project, so asking for it on the 200-card `todo` lane — which can
  never be granted the gate — would add a per-request read to the lane that must stay cheapest.
  */
  const reviewColumns = gateClaimed
    ? await resolveProjectColumnsForRoles(store, ATTENTION_REVIEW_ROLES, { memo: "epoch-bound" })
    : null;
  const reviewScope = reviewColumns !== null && columns.every((column) => reviewColumns.has(column));
  const scope = taskQueueScopeSignature(columns, reviewScope, options.nodeScope);
  const cursor = options.cursor ? decodeTaskQueueCursor(options.cursor, layer.projectId ?? "", order, scope) : undefined;

  const [total, rows] = await Promise.all([
    countLiveTasks(layer, { columns, nodeScope: options.nodeScope }),
    store.listTasks({
      columns: columns as ColumnId[],
      nodeScope: options.nodeScope,
      includeArchived: false,
      slim: true,
      // FNXC:TaskLogProjections 2026-10-10-20:01 (RUFU-615): same settlement as the board page above —
      // a lane-scoped feed reads badges from the write-time projections, not from the log column.
      excludeLog: true,
      /*
      FNXC:BoardReadProjection 2026-11-18-04:58 (RUFU-479): a LANE page is a board page.
      The whole-board arm has shipped `compactBoardFeed` since FNXC:BoardFeedCompaction 2026-09-17-14:49,
      but the per-lane reads the board actually issues (`/tasks/page?columns=<lane>&order=queue`) never
      asked for it, so every lane head paid for `summary`, both comment arrays, the four reviewer step
      bodies and the whole `source_metadata` blob — transferred, parsed, and rendered as nothing. The
      same RUFU-902 changeset that measured the Done lane at 8.07 MB of a 10.02 MB response, 4.6 MB of it
      exactly the fields this compaction drops, is the evidence that this is where the per-card cost lived.
      Asking for it here also activates the SQL-side projection (the flag now defaults ON), so the dropped
      payload stops being transferred at all rather than being built by the driver and discarded.

      The field policy is unchanged from the whole-board page's, which is the point: one card, one shape,
      whichever endpoint listed it. `board-feed-payload-projection` and `lane-read-projection-parity` own
      that identity; the detail-modal bodies a reviewer needs stay on `GET /api/tasks/:id`.
      */
      compactBoardFeed: true,
      limit: limit + 1,
      sort: order === "intake" ? "intake-desc" : order === "attention" ? "attention-order" : "queue-order",
      startupMemo: false,
      /*
      FNXC:BoardOrdering 2026-11-13-09:30:
      The gate is part of the ORDER, not only of the cursor, so it is passed for a head page too — a
      first page sorted with the arm on and a continuation computed with it off would resume on a tier
      the first page never contained. `taskAttentionPageKey` below receives the same resolved value.
      */
      ...(order === "attention" ? { attentionReviewScope: reviewScope } : {}),
      ...(cursor
        ? order === "intake"
          ? { afterIntakeKey: { createdAt: cursor.createdAt, id: cursor.id } }
          : order === "attention"
            ? { afterAttentionKey: { sequence: cursor.sequence, tier: cursor.tier as AttentionTier, createdAt: cursor.createdAt, id: cursor.id } }
            : { afterQueueKey: { sequence: cursor.sequence, createdAt: cursor.createdAt, id: cursor.id } }
        : {}),
    }),
  ]);
  const hasMore = rows.length > limit;
  const tasks = rows.slice(0, limit);
  const last = tasks.at(-1);
  const nextCursor = hasMore && last
    ? Buffer.from(JSON.stringify({
        v: 1,
        projectId: layer.projectId ?? "",
        order,
        scope,
        ...(order === "attention" ? taskAttentionPageKey(last, { reviewScope }) : taskQueuePageKey(last)),
      } satisfies TaskQueueCursorPayload), "utf8").toString("base64url")
    : null;
  return { tasks, total, hasMore, nextCursor };
}

export interface CompletedTaskCounts {
  byColumn: Record<string, number>;
  byWorkflow: Record<string, Record<string, number>>;
}

export interface CompletedTaskPage {
  tasks: Task[];
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
  counts: CompletedTaskCounts;
}

/*
FNXC:TaskQueueOrder 2026-09-17-12:07:
The cursor contract version is bumped to 2 with FN-509's removal of the selectable Done sort. A v1
cursor was minted under a sort the server no longer honours, so replaying it would interleave two
different total orders and produce gaps or duplicates; rejecting it forces a clean restart at the
head instead.
*/
type CompletedCursorPayload = {
  v: 2;
  projectId: string;
  completionAt: string;
  numericSuffix: string;
  id: string;
};

function decodeCompletedCursor(cursor: string, projectId: string): CompletedCursorPayload {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<CompletedCursorPayload>;
    if (parsed.v !== 2 || parsed.projectId !== projectId || typeof parsed.id !== "string"
      || typeof parsed.numericSuffix !== "string" || !/^\d+$/.test(parsed.numericSuffix)
      || typeof parsed.completionAt !== "string" || Number.isNaN(Date.parse(parsed.completionAt))) {
      throw new Error("mismatch");
    }
    return parsed as CompletedCursorPayload;
  } catch {
    throw new TypeError("Invalid completed-task cursor");
  }
}

/**
 * Return a stable keyset page from every workflow completion lane, together with exact scoped counts.
 *
 * FNXC:DoneKeysetPagination 2026-09-08-22:25:
 * The opaque continuation binds project, sort mode, and the final total-order key. Clients must replay only this server cursor: deriving an offset from deduplicated or SSE-mutated rows can skip permanent history entries.
 */
export async function listCompletedTasksImpl(
  store: TaskStore,
  options?: { limit?: number; cursor?: string; slim?: boolean; compactBoardFeed?: boolean },
): Promise<CompletedTaskPage> {
  const rawLimit = options?.limit ?? 50;
  const limit = Math.min(500, Math.max(1, Math.trunc(rawLimit) || 50));
  const completeColumns = [...await resolveProjectColumnsForRoles(store, ["complete"], { memo: "epoch-bound" })] as ColumnId[];
  const layer = store.asyncLayer;
  if (!layer) throw new Error("Completed-task pagination requires the async task backend");
  const projectId = layer.projectId ?? "";
  const cursor = options?.cursor ? decodeCompletedCursor(options.cursor, projectId) : undefined;
  const defaultWorkflowId = (await store.getDefaultWorkflowId()) ?? "builtin:coding";
  const result = await readCompletedTaskPage(layer, { columns: completeColumns, limit, cursor, defaultWorkflowId });
  const hasMore = result.rows.length > limit;
  const pageRows = result.rows.slice(0, limit);
  const tasks = pageRows.map((row) => store.rowToTask(store.pgRowToTaskRow(row)));
  /*
  FNXC:BoardFeedCompaction 2026-09-27-20:52 (RUFU-378):
  The Done lane is rendered by the same `TaskCard` contract as the paged board feed, so it renders
  step identity/status and never a step body. Measured live on the RunFusion board: `GET
  /api/tasks/done?limit=50` returned 2.35 MB (47 KB per card) because this path never went through
  `compactBoardFeedRow`, while `GET /api/tasks/page` already did. The same four step bodies and the
  per-column `summary` dominate the Done payload — 2.35 MB of `workflowStepResults` plus 2.26 MB of
  `summary` out of the 8.07 MB the Done lane carried in `GET /api/tasks`.

  Compaction runs on the mapped rows, after hydration, exactly as the list path does it, so derived
  badges (`computeRetrySummary` counts `priorAttempts`) are computed from the real bodies first.
  Omitted means the full shape: engine consumers that read reviewer bodies keep getting them.
  */
  const doneFeedCostVisible = options?.compactBoardFeed ? await resolveBoardFeedCostVisibility(store) : false;
  if (options?.compactBoardFeed) for (const task of tasks) compactBoardFeedRow(task, { includeTokenUsage: doneFeedCostVisible });
  const last = tasks.at(-1);
  const completionAt = last ? (last.columnMovedAt ?? last.updatedAt ?? last.createdAt) : undefined;
  const numericSuffix = last?.id.match(/-([0-9]+)$/)?.[1] ?? "0";
  const nextCursor = hasMore && last
    ? Buffer.from(JSON.stringify({ v: 2, projectId, completionAt: completionAt!, numericSuffix, id: last.id } satisfies CompletedCursorPayload), "utf8").toString("base64url")
    : null;
  return { tasks, total: result.total, hasMore, nextCursor, counts: result.counts };
}

export async function listTasksModifiedSinceImpl(store: TaskStore, since: string, limit?: number, opts?: { includeArchived?: boolean },): Promise<{ tasks: Task[]; hasMore: boolean }> {
    if (Number.isNaN(Date.parse(since))) {
      throw new TypeError("listTasksModifiedSince: invalid since cursor");
    }

    const defaultLimit = 50;
    const resolvedLimit = typeof limit !== "number" || !Number.isFinite(limit)
      ? defaultLimit
      : Math.max(1, Math.min(200, Math.floor(limit)));
    const includeArchived = opts?.includeArchived ?? false;

    /*
    FNXC:SqliteFinalRemoval 2026-06-25-10:55:
    Backend-mode listTasksModifiedSince: query the PG tasks table via Drizzle
    with the same cursor pagination semantics as the SQLite path (strict
    greater-than updatedAt, ASC order, LIMIT+1 to detect hasMore). Active-task
    filtering (deleted_at IS NULL) and optional archived-column exclusion are
    applied. The result rows are converted via pgRowToTaskRow + rowToTask and
    hydrated with the same derived signals as the SQLite path.
    */
    const now = Date.now();
    const settings = await store.getSettingsFast();
    const staleThresholds: TaskAgeStalenessThresholds = {
      inProgressWarningMs: settings.staleInProgressWarningMs,
      inProgressCriticalMs: settings.staleInProgressCriticalMs,
      inReviewWarningMs: settings.staleInReviewWarningMs,
      inReviewCriticalMs: settings.staleInReviewCriticalMs,
    };
    let disableAgeStalenessHydration = false;

        const { and, asc, eq, gt, notInArray, sql } = await import("drizzle-orm");
    const schema = await import("../postgres/schema/index.js");
    const conditions = [
      sql`(${schema.project.tasks.deletedAt} IS NULL)`,
      gt(schema.project.tasks.updatedAt, since),
    ];
    if (!includeArchived) {
      /*
      FNXC:ForkedProductLine 2026-11-21-21:21 (RUFU-564):
      This filter backs the SSE watcher and modified-since polling, so it must never publish the
      archive lane into the dashboard's live task list while the caller asked for live rows only.
      d3204c1eeb replaced trait resolution with a fixed sentinel and asserted archive "is no longer a
      workflow role"; on the upstream vocabulary that assertion is false, so the exclusion resolves from
      the `archived` trait again and keeps its legacy-id fallback.

      FNXC:LaneVocabularyMemo 2026-12-15-14:19 (RUFU-1359):
      A read-only live-row filter (never a mover), so it takes the epoch-bound memo like every other
      filter in this file; see the listTasksImpl site for the measurement.
      */
      const historicalSentinels = await resolveArchivedLanes(store, { memo: "epoch-bound" });
      if (historicalSentinels && historicalSentinels.size > 0) {
        conditions.push(notInArray(schema.project.tasks.column, [...historicalSentinels]));
      } else {
        conditions.push(sql`${schema.project.tasks.column} != 'archived'`);
      }
    }
    const layer = store.asyncLayer!;
    // FNXC:MultiProjectIsolation 2026-07-10: scope the incremental-sync scan
    // (backs the SSE watcher / modified-since polling) to the bound project so
    // one project's dashboard never receives another project's task updates.
    if (layer.projectId) {
      conditions.push(eq(schema.project.tasks.projectId, layer.projectId));
    }
    const pgRows = await layer.db
      .select()
      .from(schema.project.tasks)
      .where(and(...conditions))
      .orderBy(asc(schema.project.tasks.updatedAt))
      .limit(resolvedLimit + 1);
    const hasMore = pgRows.length > resolvedLimit;
    /* FNXC:TasksListReadScope 2026-11-20-06:45 (RUFU-585): scoped to this page's own ids (the
       +1 look-ahead row included), not the whole cluster's queue. See `getMergeQueuedTaskIdsAsyncImpl`. */
    const mergeQueuedTaskIds = await store.getMergeQueuedTaskIdsAsync(pgRows.map((row) => String(row.id)));
    /*
    FNXC:WorkflowLifecycleColumns 2026-07-28-04:00 (PR #2470 review, P1):
    Pre-resolve hold columns for the PAUSED rows only, before the synchronous
    hydration map below.

    Two constraints shape this. The map is sync, so an await cannot go inside it
    without converting a hot board-list path to Promise.all — a restructure this
    fix does not need. And `getStalePausedTodoSignal` is a no-op for a card that
    is not paused, so resolving for every row would buy nothing at real cost:
    paused cards are a small minority of a board, and the shared `irCache` means
    those few resolve one IR per workflow. A board with no paused cards does zero
    extra work.
    */
    const pageRows = pgRows.slice(0, resolvedLimit);
    const holdColumnByTaskId = new Map<string, string>();
    /*
    FNXC:WorkflowLifecycleColumns 2026-07-29-15:20:
    The review column is pre-resolved here for the same reason the hold column is: the
    row mapping below is SYNCHRONOUS, so a per-row `await` is not available to it. Both
    share one IR cache, so a page spanning three workflows reads three IRs regardless of
    card count. Unlike hold — which only matters for a paused card — the review signals
    apply to any row, so this resolves for every row on the page.
    */
    const reviewColumnsByTaskId = new Map<string, ReadonlySet<string>>();
    /* FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217 AC4): sync row map below cannot await,
       so the gate ids the stall badge forwards ride the same precompute as the review lanes. */
    const stallGateIdsByTaskId = new Map<string, ReadonlySet<string> | undefined>();
    const lifecycleByTaskId = new Map<string, Awaited<ReturnType<typeof resolveTaskLifecycleColumns>>>();
    /*
    FNXC:WorkflowScheduling 2026-09-06 (merge origin/main dd808ed2c6):
    The selection prefetch is hoisted OUT of the lane-resolution block so the stall/bypass prelude
    below shares the one populated cache — the modified-since batching test counts exactly ONE batch
    read per pass, and a second prefetch or un-threaded hydrator would break the zero-singles rule.
    */
    const selectionCache = new Map<string, import("../workflows/workflow-ir-resolver.js").WorkflowSelection | undefined>();
    await prefetchWorkflowSelections(store, pageRows.map((row) => row.id), selectionCache);
    {
      /* FNXC:WorkflowScheduling 2026-09-05-23:12: Incremental hydration resolves multiple lanes per row, so selection prefetch prevents its former 2–3 reads per task while absent selections retain builtin:coding behavior. The one populated cache is the hoisted `selectionCache` above — a second prefetch here would re-read the batch and break the zero-singles rule that `prefetchWorkflowSelections` is asserted against. */
      const irCache = new Map<string, WorkflowIr>();
      for (const pgRow of pageRows) {
        const row = store.pgRowToTaskRow(pgRow);
        /*
        FNXC:RowHydrationCost 2026-11-08-01:38 (RUFU-871):
        This row was hydrated TWICE — once as an argument to `resolveStallGateIdsForTask` and
        once for the `.paused` test — and both results were thrown away, because the task the
        board actually returns is built by the stall-reason prelude below. Measured per-row
        hydration cost is 229.6 us for a ~24 kB row, so a 100-card page paid ~23 ms of pure
        duplicate work per extra call. One hydration per row here, consumed by both readers.
        */
        const task = store.rowToTask(row);
        reviewColumnsByTaskId.set(row.id, await resolveReviewColumnsForTask(store, row.id, irCache, selectionCache));
        stallGateIdsByTaskId.set(row.id, await resolveStallGateIdsForTask(store, task, irCache, selectionCache));
        lifecycleByTaskId.set(row.id, await resolveTaskLifecycleColumns(store, row.id, irCache, selectionCache));
        if (task.paused !== true) continue;
        holdColumnByTaskId.set(row.id, await resolveHoldColumnForTask(store, row.id, irCache, selectionCache));
      }
    }
    /*
    FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174):
    The row map below is SYNCHRONOUS, so the stall derivation resolves here — the same precompute
    pattern `holdColumnByTaskId` established for this exact reason. This pass already resolved
    review lanes and lifecycle lanes per row above, so the derivation adds no lane re-resolves.
    Each row converts exactly ONCE: the sync map consumes the same task objects the prelude built.
    Suppressed rows (merge-queued OR fresh agent-log activity — the stalledReview rule) are skipped
    with zero resolver work, matching the helper's own suppression gate. References covered by
    this page answer from `localColumnByTaskId` with no read; a reference outside it pays one.
    */
    const stallReasonByTaskId = new Map<string, TaskStallReason | undefined>();
    // FNXC:ReviewLaneBypass 2026-09-03-13:15 (RUFU-179): same prelude pattern — the sync row map
    // below cannot await, so the capability resolves here, on its own suppression-free schedule.
    const reviewBypassByTaskId = new Map<string, ReviewBypassTarget | undefined>();
    /* FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4): the Retry refusal rides the same
       prelude schedule as the waiver it mirrors, and is gated on that answer, so an ordinary card pays nothing. */
    const retryRefusalByTaskId = new Map<string, ApprovalDestroyingRetry | undefined>();
    const preludeTaskByTaskId = new Map<string, Task>();
    {
      const irCache = new Map<string, WorkflowIr>();
      const localColumnByTaskId = new Map<string, string>();
      for (const pgRow of pageRows) {
        if (typeof pgRow.id === "string" && typeof pgRow.column === "string") {
          localColumnByTaskId.set(pgRow.id, pgRow.column);
        }
      }
      for (const pgRow of pageRows) {
        const task = store.rowToTask(store.pgRowToTaskRow(pgRow));
        preludeTaskByTaskId.set(task.id, task);
        /* FNXC:ReviewLaneBypass 2026-09-03-13:15 (RUFU-179): computed BEFORE the stall-suppression
           branch below and never skipped by it — merge-queued or actively-logging cards keep their
           capability; only the store's own gates (lane, pause, gate state) decide. */
        reviewBypassByTaskId.set(task.id, applyReviewBypassDecision(task, await resolveReviewBypassForTask(store, task, irCache, selectionCache)));
        /* FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4): derived in the same prelude
           pass, off the same warm IR cache, and gated on the waiver answer above — see `resolveRetryRefusalForTask`. */
        retryRefusalByTaskId.set(task.id, await resolveRetryRefusalForTask(store, task, reviewBypassByTaskId.get(task.id), irCache, selectionCache));
        const reviewColumnsForRow = reviewColumnsByTaskId.get(task.id) ?? new Set<string>(["in-review"]);
        /*
        FNXC:MergeWindowPhase 2026-12-09-18:02 (RUFU-1392):
        This arm used to pre-empt the row with `undefined` and `continue` before the hydrator ran at
        all, so a suppressed merge-queued card could never name its phase even through the narrow arm.
        It now passes `suppressed: true` INTO the hydrator instead of skipping the row: the same narrow
        arm inside `deriveTaskStallReason` decides, and a suppressed card with no episode still answers
        `undefined` exactly as the pre-emption did.
        */
        stallReasonByTaskId.set(task.id, await hydrateTaskStallReason(store, task, {
          now,
          settings,
          suppressed: mergeQueuedTaskIds.has(task.id) || hasFreshAgentLogActivitySinceTaskUpdate(store, task, now, reviewColumnsForRow),
          /* FNXC:MergeWindowPhase 2026-12-09-18:02 (RUFU-1392): queue membership threaded for the phase arm. */
          mergeQueued: mergeQueuedTaskIds.has(task.id),
          reviewColumns: reviewColumnsForRow,
          lifecycle: lifecycleByTaskId.get(task.id),
          irCache,
          selectionCache,
          localColumnByTaskId,
        }));
      }
    }
    const tasks = pageRows.map((pgRow) => {
      // FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174): the prelude above already converted
      // every page row; consume the same object so one page parses its JSON columns once.
      const task = preludeTaskByTaskId.get(pgRow.id as string) ?? store.rowToTask(store.pgRowToTaskRow(pgRow));
      const isMergeQueued = mergeQueuedTaskIds.has(task.id);
      /*
      FNXC:WorkflowLifecycle 2026-07-05-15:40:
      In-review merge/review agents stream progress to agent-log JSONL without
      necessarily mutating the task row. Treat fresh agent-log writes as active
      ownership for stall-badge hydration so the board does not show
      Stalled/Merge stalled while a merger is visibly making progress. Restores
      main's FNXC:WorkflowLifecycle 2026-07-01-23:27 behavior, which the
      PostgreSQL cutover's store split predated.
      */
      const reviewColumnsForRow = reviewColumnsByTaskId.get(task.id) ?? new Set<string>(["in-review"]);
      const hasFreshAgentLogActivity = hasFreshAgentLogActivitySinceTaskUpdate(store, task, now, reviewColumnsForRow);
      const executingTaskIds = hasFreshAgentLogActivity ? new Set<string>([task.id]) : undefined;
      task.inReviewStall = isMergeQueued ? undefined : getInReviewStallReason(task, {
        now,
        reviewColumns: reviewColumnsForRow,
        requiredPreMergeStepIds: stallGateIdsByTaskId.get(task.id),
        executingTaskIds,
        autoMerge: allowsAutoMergeProcessing(task, settings),
        engineActiveSinceMs: settings.engineActiveSinceMs,
        engineActivationGraceMs: settings.engineActivationGraceMs,
        /* FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052): measured merge-lane liveness; the
           read side's pending answer is the isMergeQueued suppression wrapping this call. */
        mergeAgentLastActivityMs: getMergeAgentLastActivityMsForStall(store, task),
      });
      task.stalePausedReview = getStalePausedReviewSignal(task, {
        now,
        thresholdMs: settings.stalePausedReviewThresholdMs,
        reviewColumns: reviewColumnsForRow,
        engineActiveSinceMs: settings.engineActiveSinceMs,
        engineActivationGraceMs: settings.engineActivationGraceMs,
      } satisfies StalePausedReviewContext);
      task.inReviewStalled = isMergeQueued ? undefined : getInReviewStalledSignal(task, {
        now,
        executingTaskIds,
        reviewColumns: reviewColumnsForRow,
        thresholdMs: settings.inReviewStalledThresholdMs,
        autoMerge: allowsAutoMergeProcessing(task, settings),
        engineActiveSinceMs: settings.engineActiveSinceMs,
        engineActivationGraceMs: settings.engineActivationGraceMs,
      } satisfies InReviewStalledContext);
      task.stalePausedTodo = getStalePausedTodoSignal(task, {
        now,
        thresholdMs: settings.stalePausedTodoThresholdMs,
        holdColumn: holdColumnByTaskId.get(task.id),
        engineActiveSinceMs: settings.engineActiveSinceMs,
        engineActivationGraceMs: settings.engineActivationGraceMs,
      });
      if (!disableAgeStalenessHydration) {
        try {
          task.ageStaleness = getTaskAgeStalenessSignal(task, {
            now,
            thresholds: staleThresholds,
            /*
            FNXC:WorkflowLifecycleColumns 2026-07-30-09:00 (fleet — the omitted sibling site):
            THE MODIFIED-SINCE PASS NEEDS THE LANES TOO. #2746 threaded `lifecycle` into the list
            pass above and left this one on the defaults, so a renamed board still produced no
            age-staleness badge for any card arriving through the incremental refresh — which is the
            path a live board actually uses after first load.

            This is the third occurrence of one specific mistake in this one file: the helper gains a
            resolved-role parameter and one of the two hydration sites is missed. The notes above
            record it for `holdColumn` (PR #2470) and then for `reviewColumn` ("same defect, same
            file, one role over"). Pinned now by reads-age-staleness-lane-hydration.test.ts, which
            asserts BOTH sites pass it rather than trusting the next reader to notice.
            */
            lifecycle: lifecycleByTaskId.get(task.id),
            engineActiveSinceMs: settings.engineActiveSinceMs,
            engineActivationGraceMs: settings.engineActivationGraceMs,
          });
        } catch (error) {
          if (error instanceof RangeError) {
            disableAgeStalenessHydration = true;
            storeLog.warn("Invalid stale task thresholds; skipping age staleness hydration for this modified-since pass", {
              error: error.message,
            });
          } else {
            throw error;
          }
        }
      }
      task.timedExecutionMs = store.computeTimedExecutionMs(task.log);
      task.stalledReview = isMergeQueued || hasFreshAgentLogActivity ? undefined : detectStalledReview(task, { now, reviewColumns: reviewColumnsForRow });
      task.retrySummary = computeRetrySummary(task);
      // FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174): board-feed parity — resolved in the
      // async prelude above, attached without extra reads because this map is synchronous.
      task.stallReason = stallReasonByTaskId.get(task.id);
      // FNXC:ReviewLaneBypass 2026-09-03-13:15 (RUFU-179): attached from the prelude map — parity
      // with the stall sites above, minus any suppression.
      task.reviewBypass = reviewBypassByTaskId.get(task.id);
      // FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4): attached from the prelude map.
      task.retryRefusal = retryRefusalByTaskId.get(task.id);
      task.log = [];
      return task;
    });
    return { tasks, hasMore };
}

async function hydrateSearchTaskRows(
  store: TaskStore,
  pgRows: Record<string, unknown>[],
  slim: boolean,
  compactBoardFeed: boolean,
  /*
  FNXC:BoardReadFieldDeclaration 2026-12-05-14:49 (RUFU-803): the caller declared `steps`, so the
  `PROMPT.md` sync below may run. A board read that does not declare it must not reach the tail at all:
  this hydrator is reached once per row, so the tail was one file read per searched card. The board-feed
  page reader passes `true` and keeps today's shape exactly.
  */
  stepsDeclared: boolean,
): Promise<Task[]> {
const now = Date.now();
const settings = await store.getSettingsFast();
/* FNXC:BoardCostBadge 2026-11-07-13:55 (RUFU-871): this pass already read the merged settings
   once for the stall signals; the spend-chip decision reuses that same read rather than adding
   one per row. */
const boardCostVisible = settings.showCostBadgeOnCards === true;
/* FNXC:TasksListReadScope 2026-11-20-06:45 (RUFU-585): the searched page asks about its own rows.
   See `getMergeQueuedTaskIdsAsyncImpl` for the measured whole-cluster shape this replaces. */
const mergeQueuedTaskIds = await store.getMergeQueuedTaskIdsAsync(pgRows.map((row) => String(row.id)));
// Shared across the page so one workflow is read once, not once per hit.
const searchPassIrCache = new Map<string, WorkflowIr>();
/* FNXC:WorkflowScheduling 2026-09-05-23:12: Search hydration has the same per-row selection N+1 as board lists; prefetch retains the default workflow for cached absent selections. */
const searchPassSelectionCache = new Map<string, import("../workflows/workflow-ir-resolver.js").WorkflowSelection | undefined>();
await prefetchWorkflowSelections(store, pgRows.map((row) => String(row.id)), searchPassSelectionCache);
await prefetchWorkflowIrs(store, pgRows.map((row) => String(row.id)), searchPassIrCache, searchPassSelectionCache);
/*
FNXC:TaskLogSideTable 2026-11-01-21:58 (RUFU-312):
One rollup read for the whole searched page, the same shape `listTasksImpl` uses. The page no longer selects
`log`, so the derived stall/timing figures must come from their authored envelope instead of being recomputed
from a column that is not in the row. Deriving from `task.log === []` would not throw — it would quietly clear
every stall badge on a searched page, which is the failure RUFU-615 moved this arithmetic out of the read path
to prevent. A page that DID select `log` issues no extra read here.
*/
const logFreeRowIds = pgRows.filter((row) => row.log === undefined).map((row) => String(row.id));
const searchLayer = store.asyncLayer;
const searchRollups = logFreeRowIds.length > 0 && searchLayer
? await readTaskLogRollups(searchLayer.db, taskLogProjectId(searchLayer), logFreeRowIds)
: null;
/*
FNXC:TaskLogProjections 2026-11-20-16:41 (RUFU-636):
The searched page is the SECOND log-free derivation site, and until this card it was the site that could not
disagree with the board only because it read less: its `getInReviewStalledSignal` call passed neither
`logLoaded` nor `projection`, so a searched card answered the in-review-quiet question from a hydrated-empty
`log` while the same card on the board answered it from its envelope — two surfaces, one card, two answers.
Both surfaces now pick their envelopes the same way (before deriving anything from them), ask the ONE
sufficiency decision, and fall back through the same gate, so parity is a shared code path and not a tested
coincidence.
*/
const logFreeEnvelopePicks = new Map<string, PickedTaskLogEnvelope>();
for (const row of pgRows) {
  if (row.log !== undefined) continue;
  logFreeEnvelopePicks.set(String(row.id), pickTaskLogEnvelope({
    rollup: searchRollups?.get(String(row.id)),
    legacyProjectionAt: row.logProjectionAt as string | null | undefined,
    legacyTimingTotalMs: typeof row.timingTotalMs === "number" ? row.timingTotalMs : null,
    legacyLogRecent: parseTaskLogRecent(row.logRecent),
  }));
}
const logFreeHistory = await gateLogFreeEnvelopeRows(
  store,
  now,
  settings.inReviewStalledThresholdMs,
  logFreeEnvelopePicks,
);
  return Promise.all(pgRows.map(async (pgRow) => {
  const task = store.rowToTask(store.pgRowToTaskRow(pgRow));
  /*
  FNXC:TaskLogSideTable 2026-11-01-21:58 (RUFU-312):
  The same newest-author rule as the board list (see `pickTaskLogEnvelope`): the row's own pair wins while it
  is the newer author, the side-table rollup wins after any pure append. `logProjectionAt` is read off the RAW
  row because `pgRowToTaskRow` cannot tell an absent column from an empty history.
  */
  const logLoaded = pgRow.log !== undefined;
  const envelope = logLoaded ? null : logFreeEnvelopePicks.get(String(pgRow.id)) ?? null;
  const logProjections = logLoaded ? null : envelope?.logRecent ?? null;
  /*
  FNXC:TaskLogProjections 2026-11-20-16:41 (RUFU-636):
  The gate's consumer on this surface, identical in meaning to the one in `listTasksImpl`: a row whose
  bounded re-read passed all four proofs derives its badges from THAT History through the log-loaded
  arithmetic, and every other row keeps the envelope answer. Derivation input ONLY — the served row keeps
  its hydrated `log`, so the payload and the whole-History `timedExecutionMs` figure are untouched.
  */
  const repairedHistory = logFreeHistory.repaired.get(String(pgRow.id));
  const badgeSourceTask = repairedHistory ? { ...task, log: repairedHistory } : task;
  const badgeLogLoaded = repairedHistory !== undefined || logLoaded;
  const badgeProjections = repairedHistory ? null : logProjections;
  const isMergeQueued = mergeQueuedTaskIds.has(task.id);
  /*
  FNXC:WorkflowLifecycle 2026-07-05-15:40:
  In-review merge/review agents stream progress to agent-log JSONL without
  necessarily mutating the task row. Treat fresh agent-log writes as active
  ownership for stall-badge hydration so the board does not show
  Stalled/Merge stalled while a merger is visibly making progress. Restores
  main's FNXC:WorkflowLifecycle 2026-07-01-23:27 behavior, which the
  PostgreSQL cutover's store split predated.
  */
  /* FNXC:WorkflowLifecycleColumns 2026-07-31-01:20 (fleet): resolved ONCE for this row — it was
     resolved inline twice below, and the fresh-activity gate could not see it at all. */
  const reviewColumnsForRow = await resolveReviewColumnsForTask(store, task.id, searchPassIrCache, searchPassSelectionCache);
  const hasFreshAgentLogActivity = hasFreshAgentLogActivitySinceTaskUpdate(store, task, now, reviewColumnsForRow);
  const executingTaskIds = hasFreshAgentLogActivity ? new Set<string>([task.id]) : undefined;
  task.inReviewStall = isMergeQueued ? undefined : getInReviewStallReason(task, {
    now,
    reviewColumns: reviewColumnsForRow,
    requiredPreMergeStepIds: isMergeQueued ? undefined : await resolveStallGateIdsForTask(store, task, searchPassIrCache, searchPassSelectionCache),
    executingTaskIds,
    autoMerge: allowsAutoMergeProcessing(task, settings),
    engineActiveSinceMs: settings.engineActiveSinceMs,
    engineActivationGraceMs: settings.engineActivationGraceMs,
    /* FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052): measured merge-lane liveness; the
       read side's pending answer is the isMergeQueued suppression wrapping this call. */
    mergeAgentLastActivityMs: getMergeAgentLastActivityMsForStall(store, task),
  });
  task.inReviewStalled = isMergeQueued ? undefined : getInReviewStalledSignal(badgeSourceTask, {
    now,
    executingTaskIds,
    reviewColumns: reviewColumnsForRow,
    thresholdMs: settings.inReviewStalledThresholdMs,
    autoMerge: allowsAutoMergeProcessing(task, settings),
    engineActiveSinceMs: settings.engineActiveSinceMs,
    engineActivationGraceMs: settings.engineActivationGraceMs,
    /*
    FNXC:TaskLogProjections 2026-11-20-16:41 (RUFU-636): THE PARITY GAP, closed. This call passed neither
    `logLoaded` nor `projection`, so `projectionOverride` fell through to the log arithmetic over a
    hydrated-empty `log` — the one read site where "no History" was answered from an array the projection
    itself calls "indistinguishable from an empty history", and the reason a searched card and the same card
    on the board could disagree about whether it is quiet.
    */
    logLoaded: badgeLogLoaded,
    projection: badgeProjections,
  } satisfies InReviewStalledContext);
  task.stalledReview = isMergeQueued || hasFreshAgentLogActivity ? undefined : detectStalledReview(badgeSourceTask, {
    now,
    reviewColumns: reviewColumnsForRow,
    logLoaded: badgeLogLoaded,
    projection: badgeProjections,
  });
  task.retrySummary = computeRetrySummary(task);
  if (slim) {
    /*
    FNXC:TaskLogSideTable 2026-11-01-21:58 (RUFU-312): one figure, two authors — recomputed from the column
    when the page loaded it, read from the envelope when it did not.
    */
    /*
    FNXC:TaskLogProjections 2026-11-20-16:41 (RUFU-636): the board lane falls back to the row's OWN stored
    sum when the winning author carries none, so this surface does too. Before this, a searched card with no
    envelope author answered `0 ms` where the board answered the stored figure — one field, two answers, and
    the parity this gate exists to hold.
    */
    task.timedExecutionMs = logLoaded
      ? store.computeTimedExecutionMs(task.log)
      : (envelope?.timingTotalMs ?? (typeof pgRow.timingTotalMs === "number" ? pgRow.timingTotalMs : 0));
    task.log = [];
  }
  // FNXC:BoardFeedCompaction 2026-09-17-14:49: same post-derivation drop as the board lane path.
  if (compactBoardFeed) compactBoardFeedRow(task, { includeTokenUsage: boardCostVisible });
  if (task.steps.length > 0) {
    return task;
  }
  // FNXC:BoardReadFieldDeclaration 2026-12-05-14:49 (RUFU-803): undeclared caller, so no PROMPT.md read.
  if (!stepsDeclared) {
    return task;
  }
  // FNXC:TaskDetailPromptResilience 2026-07-10-16:00 (merge port from main):
  // an unreadable PROMPT.md must not reject this Promise.all and 500 the
  // entire search — degrade to the persisted (empty) steps and log.
  try {
    const steps = await store.parseStepsFromPrompt(task.id);
    return steps.length > 0 ? { ...task, steps } : task;
  } catch (err) {
    // FNXC:ListReadPromptParseCache 2026-10-02-11:59 (RUFU-495): a malformed PROMPT.md stays malformed, so this
    // warning used to repeat on every read of the same card (~1.7 lines/s on the production board). Same
    // signal, once per card — and because the gate keys on the CARD ID, once per process across every read
    // surface, not once per surface (RUFU-495 residual pass).
    // FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577): ERROR-level structured record plus the derived
    // field on the row. This hydrator intentionally carries NO `stallReason` (see the read-note above it),
    // so there is no chip to re-derive here and nothing to reorder - the field is the whole surface.
    const record = buildStepSyncFailureRecord(join(store.taskDir(task.id), "PROMPT.md"), err, { taskId: task.id });
    const detail = `failed to sync steps from PROMPT.md for ${task.id} during searchTasks: ${record.message}`;
    if (shouldWarnPromptParseFailure(store, task.id, detail)) {
      storeLog.error(`[task-detail][FNXC:StepSyncFailure] ${detail}`, {
        taskId: task.id,
        promptPath: record.promptPath,
        code: record.code,
        ...(record.line !== undefined ? { line: record.line } : {}),
        ...(record.heading !== undefined ? { heading: record.heading } : {}),
      });
    }
    task.stepSyncFailure = record;
    return task;
  }
}));

}

export async function searchTasksImpl(store: TaskStore, query: string, options?: { limit?: number; offset?: number; slim?: boolean; includeArchived?: boolean; fields?: readonly TaskListReadField[]; excludeLog?: boolean }): Promise<Task[]> {
    // FNXC:RuntimePersistenceAsync 2026-06-24-11:00:
    // Backend-mode searchTasks delegates live rows to the generated tsvector
    // index and composes cold-storage matches when requested.
        const trimmedQuery = query?.trim();
    if (!trimmedQuery) {
      return store.listTasks(options);
    }
    const layer = store.asyncLayer!;
    /*
    FNXC:BoardReadFieldDeclaration 2026-12-05-14:49 (RUFU-803): the same declaration rule `listTasksImpl`
    applies to `finalizeSlimListTask`, spelled identically and evaluated once per pass. Absent means wide
    (today's behavior, byte-for-byte); present without `steps` means this pass reads no `PROMPT.md` at all.
    The inline hydrator below is the fork's SECOND copy of the step-sync tail (the first is
    `hydrateSearchTaskRows`); both are gated, because gating one arm and leaving the other is the Surface
    Enumeration failure this program keeps hitting.
    */
    const stepsDeclared = options?.fields === undefined || options.fields.includes("steps");
    const limit = options?.limit;
    const offset = options?.offset ?? 0;
    if (limit !== undefined && Math.max(0, limit) === 0) return [];
    const includeArchived = options?.includeArchived ?? false;
    const slim = options?.slim ?? false;
    // The tsvector path is the primary search (GIN-backed). The LIKE path is
    // a fallback if the tsvector query returns no results (e.g., if the search
    // index is cold).
    const mergedPrefixLimit = includeArchived && limit !== undefined
      ? Math.max(0, offset) + Math.max(0, limit)
      : undefined;
    const sourceLimit = includeArchived ? mergedPrefixLimit : limit;
    const sourceOffset = includeArchived ? 0 : offset;
    /*
    FNXC:WorkflowResolvedColumns 2026-07-31-23:59 / RUFU-564 2026-11-21-21:21:
    Live search excludes the project's `archived` lanes and soft-deleted rows. Internal forensic reads
    may explicitly compose cold snapshots. d3204c1eeb had this read a fixed sentinel; the resolved set is
    what upstream's own call site used.
    */
    const searchHistoricalSentinels = await resolveArchivedLanes(store, { memo: "epoch-bound" });
    let pgRows = await searchTasksTsvector(layer.db, trimmedQuery, {
      limit: sourceLimit,
      offset: sourceOffset,
      includeArchived,
      archivedColumns: searchHistoricalSentinels,
      // FNXC:MultiProjectIsolation 2026-07-10: scope search to the bound project
      // (load-bearing for the CREATE-time near-duplicate check via searchTasks).
      projectId: layer.projectId,
      // FNXC:BoardReadFieldDeclaration 2026-12-05-14:49 (RUFU-803): forwarded declaration; an undeclared read keeps today's SELECT.
      ...(options?.fields !== undefined ? { fields: options.fields, excludeLog: options.excludeLog === true } : {}),
    });
    if (pgRows.length === 0 && !isLiteralOnlySearchQuery(trimmedQuery)) {
      /*
      FNXC:TaskStoreSearch 2026-11-01-20:25 (RUFU-312 step 6, measured red at base 7a9981a71f):
      The fallback exists for a cold or unusable tsvector index, and it tokenizes: `sanitizeSearchTokens`
      strips FTS operators, so `foo*` becomes `foo`. For a LITERAL-ONLY query the primary path already answered
      with the literal arm alone — that is `buildTaskSearchPredicate`'s documented rule — so an empty result is
      the ANSWER, and re-running a punctuation-stripped LIKE here re-admitted exactly the rows the literal rule
      exists to exclude (`foo*` matching a card titled `foo`). Same guard as membership and ranking, one seam:
      a lexical query keeps its cold-index fallback, a literal query never gets a second, narrower-still
      reading of what the operator typed.

      FNXC:TaskStoreSearch 2026-11-18-02:19 (RUFU-680) — the scope of "literal-only" above is now stated
      precisely, because the gate is keyed on it and the old wording read as "any punctuation". A plan is
      literal-only for a query with no tokens, for one that yields no word lexeme at all (`%`, `_`, `% _`), and
      for exactly ONE punctuated raw token (`.txt`, `foo*`, `RUFU-276`) — the shape whose entire intent IS the
      punctuated string. A MULTI-token punctuated query is not gated here: it is lexical, it did get a full
      ranked primary answer, and if that answer came back empty a cold index is the live explanation, so its
      fallback must still run. Suppressing that shape was the recall defect — it is the same gate that turned
      `memory long-term budget over budget consolidation` into a confident "no duplicate exists".
      */
      pgRows = await searchTasksLike(layer.db, trimmedQuery, {
        limit: sourceLimit,
        offset: sourceOffset,
        includeArchived,
        archivedColumns: searchHistoricalSentinels,
        projectId: layer.projectId,
        // FNXC:BoardReadFieldDeclaration 2026-12-05-14:49 (RUFU-803): the cold-index fallback declares the
        // same columns as the primary path, or a fallback page would be a wider row than the page it replaced.
        ...(options?.fields !== undefined ? { fields: options.fields, excludeLog: options.excludeLog === true } : {}),
      });
    }
    const now = Date.now();
    const settings = await store.getSettingsFast();
    /* FNXC:TasksListReadScope 2026-11-20-06:45 (RUFU-585): this search page asks about its own rows.
       See `getMergeQueuedTaskIdsAsyncImpl` for the measured whole-cluster shape this replaces. */
    const mergeQueuedTaskIds = await store.getMergeQueuedTaskIdsAsync(pgRows.map((row) => String(row.id)));
    // Shared across the page so one workflow is read once, not once per hit.
    const searchPassIrCache = new Map<string, WorkflowIr>();
    /* FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174): the stall resolver answers references
       covered by this search page from its own rows (raw rows, so no JSON parse), paying at most
       one indexed read for a reference outside the page. */
    const searchLocalColumns = new Map<string, string>();
    for (const pgRow of pgRows) {
      if (typeof pgRow.id === "string" && typeof pgRow.column === "string") {
        searchLocalColumns.set(pgRow.id, pgRow.column);
      }
    }
    /* FNXC:WorkflowScheduling 2026-09-05-23:12: Search hydration has the same per-row selection N+1 as board lists; prefetch retains the default workflow for cached absent selections. */
    const searchPassSelectionCache = new Map<string, import("../workflows/workflow-ir-resolver.js").WorkflowSelection | undefined>();
    await prefetchWorkflowSelections(store, pgRows.map((row) => String(row.id)), searchPassSelectionCache);
    /* FNXC:WorkflowScheduling 2026-09-05-23:12 (ported by merge origin/main f59f9ead92 -> main, 2026-09-09):
       upstream warms the IR cache once per search pass beside the selection prefetch. This stays the fork's
       inline hydrator because it is the only copy that carries RUFU-174 `stallReason` and RUFU-179
       `reviewBypass` parity; upstream's extracted `hydrateSearchTaskRows` does not. */
    await prefetchWorkflowIrs(store, pgRows.map((row) => String(row.id)), searchPassIrCache, searchPassSelectionCache);
    const tasks = await Promise.all(pgRows.map(async (pgRow) => {
      const task = store.rowToTask(store.pgRowToTaskRow(pgRow));
      const isMergeQueued = mergeQueuedTaskIds.has(task.id);
      /*
      FNXC:WorkflowLifecycle 2026-07-05-15:40:
      In-review merge/review agents stream progress to agent-log JSONL without
      necessarily mutating the task row. Treat fresh agent-log writes as active
      ownership for stall-badge hydration so the board does not show
      Stalled/Merge stalled while a merger is visibly making progress. Restores
      main's FNXC:WorkflowLifecycle 2026-07-01-23:27 behavior, which the
      PostgreSQL cutover's store split predated.
      */
      /* FNXC:WorkflowLifecycleColumns 2026-07-31-01:20 (fleet): resolved ONCE for this row — it was
         resolved inline twice below, and the fresh-activity gate could not see it at all. */
      const reviewColumnsForRow = await resolveReviewColumnsForTask(store, task.id, searchPassIrCache, searchPassSelectionCache);
      // FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174): one struct build on the shared cache,
      // consumed by the stall derivation below (search never had a lifecycle need of its own).
      const rowLifecycle = await resolveTaskLifecycleColumns(store, task.id, searchPassIrCache, searchPassSelectionCache);
      const hasFreshAgentLogActivity = hasFreshAgentLogActivitySinceTaskUpdate(store, task, now, reviewColumnsForRow);
      const executingTaskIds = hasFreshAgentLogActivity ? new Set<string>([task.id]) : undefined;
      task.inReviewStall = isMergeQueued ? undefined : getInReviewStallReason(task, {
        now,
        reviewColumns: reviewColumnsForRow,
        requiredPreMergeStepIds: isMergeQueued ? undefined : await resolveStallGateIdsForTask(store, task, searchPassIrCache, searchPassSelectionCache),
        executingTaskIds,
        autoMerge: allowsAutoMergeProcessing(task, settings),
        engineActiveSinceMs: settings.engineActiveSinceMs,
        engineActivationGraceMs: settings.engineActivationGraceMs,
        /* FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052): measured merge-lane liveness; the
           read side's pending answer is the isMergeQueued suppression wrapping this call. */
        mergeAgentLastActivityMs: getMergeAgentLastActivityMsForStall(store, task),
      });
      task.inReviewStalled = isMergeQueued ? undefined : getInReviewStalledSignal(task, {
        now,
        executingTaskIds,
        reviewColumns: reviewColumnsForRow,
        thresholdMs: settings.inReviewStalledThresholdMs,
        autoMerge: allowsAutoMergeProcessing(task, settings),
        engineActiveSinceMs: settings.engineActiveSinceMs,
        engineActivationGraceMs: settings.engineActivationGraceMs,
      } satisfies InReviewStalledContext);
      task.stalledReview = isMergeQueued || hasFreshAgentLogActivity ? undefined : detectStalledReview(task, { now, reviewColumns: reviewColumnsForRow });
      task.retrySummary = computeRetrySummary(task);
      /* FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174): parity with the board/detail feeds — the
         search hits carry the same reason the operator sees on the card. Archived matches merged
         below are cold-storage snapshots and stay terminal-by-construction (no reason). */
      /*
      FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577): hoisted so the parse-failure branch below can
      RE-RUN this same derivation with the SAME per-pass inputs and the SAME suppression.
      */
      const searchStallOptions = {
        now,
        settings,
        suppressed: isMergeQueued || hasFreshAgentLogActivity,
        /* FNXC:MergeWindowPhase 2026-12-09-17:58 (RUFU-1392): queue membership threaded for the phase arm. */
        mergeQueued: isMergeQueued,
        reviewColumns: reviewColumnsForRow,
        lifecycle: rowLifecycle,
        irCache: searchPassIrCache,
        selectionCache: searchPassSelectionCache,
        localColumnByTaskId: searchLocalColumns,
      };
      task.stallReason = await hydrateTaskStallReason(store, task, searchStallOptions);
      /* FNXC:ReviewLaneBypass 2026-09-03-13:15 (RUFU-179): search parity — a card reached through
         search offers exactly what the board and detail views offer. Search rows are full selects,
         and the slim strip below only zeroes `log`, so results are real here too. */
      applyReviewBypassDecision(task, await resolveReviewBypassForTask(store, task, searchPassIrCache, searchPassSelectionCache));
      /* FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4): search parity — a card reached
         through search refuses exactly the Retry the board and detail views refuse. */
      task.retryRefusal = await resolveRetryRefusalForTask(store, task, task.reviewBypass, searchPassIrCache, searchPassSelectionCache);
      if (slim) {
        task.timedExecutionMs = store.computeTimedExecutionMs(task.log);
        task.log = [];
      }
      if (task.steps.length > 0) {
        return task;
      }
      // FNXC:BoardReadFieldDeclaration 2026-12-05-14:49 (RUFU-803): undeclared caller — this pass reads no
      // card's PROMPT.md. The `steps.length > 0` early return and the warn-once `catch` below stay for a
      // caller that DID declare `steps`; the gate removes the read, not the error handling.
      if (!stepsDeclared) {
        return task;
      }
      // FNXC:TaskDetailPromptResilience 2026-07-10-16:00 (merge port from main):
      // an unreadable PROMPT.md must not reject this Promise.all and 500 the
      // entire search — degrade to the persisted (empty) steps and log.
      try {
        const steps = await store.parseStepsFromPrompt(task.id);
        return steps.length > 0 ? { ...task, steps } : task;
      } catch (err) {
        // FNXC:ListReadPromptParseCache 2026-10-02-11:59 (RUFU-495): a malformed PROMPT.md stays malformed, so this
        // warning used to repeat on every read of the same card (~1.7 lines/s on the production board). Same
        // signal, once per card — and because the gate keys on the CARD ID, once per process across every read
        // surface, not once per surface (RUFU-495 residual pass).
        // FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577): ERROR-level structured record, the derived
        // field on the returned object (spread-safe: it rides the object this branch returns), and the chip
        // re-derived with this site's own inputs and suppression.
        const record = buildStepSyncFailureRecord(join(store.taskDir(task.id), "PROMPT.md"), err, { taskId: task.id });
        const detail = `failed to sync steps from PROMPT.md for ${task.id} during searchTasks: ${record.message}`;
        if (shouldWarnPromptParseFailure(store, task.id, detail)) {
          storeLog.error(`[task-detail][FNXC:StepSyncFailure] ${detail}`, {
            taskId: task.id,
            promptPath: record.promptPath,
            code: record.code,
            ...(record.line !== undefined ? { line: record.line } : {}),
            ...(record.heading !== undefined ? { heading: record.heading } : {}),
          });
        }
        const failed: Task = { ...task, stepSyncFailure: record };
        failed.stallReason = await hydrateTaskStallReason(store, failed, searchStallOptions);
        return failed;
      }
    }));
    if (!includeArchived) return tasks;
    /*
    FNXC:PostgresArchiveReads 2026-07-14-17:09:
    Search pagination is global across live and archived matches. Query both project-scoped sources without per-source offsets, keep the established live-then-archive ordering, deduplicate by task id, then apply the requested page.
    */
    /*
    FNXC:PostgresArchiveReadPerformance 2026-07-14-17:50:
    Search preserves its live-results-first contract. For a finite page only the first offset+limit live matches can contribute; cold matches are fetched in bounded chunks until deduplication against authoritative live IDs fills the requested prefix or cold storage is exhausted.
    */
    const target = mergedPrefixLimit;
    const archiveEntries: ArchivedTaskEntry[] = [];
    if (target === undefined || tasks.length < target) {
      const chunkSize = target === undefined ? undefined : Math.max(1, target - tasks.length);
      let archiveOffset = 0;
      while (true) {
        const chunk = await searchArchivedTasks(layer.db, trimmedQuery, chunkSize, layer.projectId, archiveOffset);
        archiveEntries.push(...chunk);
        if (chunkSize === undefined || chunk.length < chunkSize) break;
        const uniqueCount = mergePrimaryById(tasks, archiveEntries.map((entry) => store.archiveEntryToTask(entry, slim))).length;
        if (target !== undefined && uniqueCount >= target) break;
        archiveOffset += chunk.length;
      }
    }
    const matches = mergePrimaryById(tasks, archiveEntries.map((entry) => store.archiveEntryToTask(entry, slim)));
    if (limit === undefined) return matches.slice(offset);
    return matches.slice(offset, offset + Math.max(0, limit));
}

/* FNXC:TaskVerificationRequest 2026-07-30-00:00: status reads are project-scoped so chat never observes another project's request. */
export async function getTaskVerificationRequestAsyncImpl(store: TaskStore, taskId: string): Promise<TaskVerificationRequest | null> {
  /*
  FNXC:SqliteDualPathCleanup 2026-07-26-13:30:
  PostgreSQL is the only runtime authority; the former non-backend early-return null path is gone.
  */
  const layer = store.asyncLayer!;
  const projectFilter = layer.projectId ? eq(schema.project.taskVerificationRequests.projectId, layer.projectId) : undefined;
  const rows = await layer.db.select().from(schema.project.taskVerificationRequests).where(and(eq(schema.project.taskVerificationRequests.taskId, taskId), ...(projectFilter ? [projectFilter] : []))).limit(1);
  const row = rows[0];
  return row ? { taskId: row.taskId, requestId: row.requestId, status: row.status as TaskVerificationStatus, profile: row.profile as TaskVerificationRequest["profile"], command: row.command, scope: row.scope as TaskVerificationRequest["scope"], requestedBy: row.requestedBy, requestedAt: row.requestedAt, ...(row.startedAt ? { startedAt: row.startedAt } : {}), ...(row.completedAt ? { completedAt: row.completedAt } : {}), ...(row.result ? { result: row.result as TaskVerificationResultSummary } : {}), ...(row.rejectionReason ? { rejectionReason: row.rejectionReason } : {}) } : null;
}

/**
 * FNXC:TaskRecommendations 2026-08-13-04:41:
 * Insights needs a dedicated narrow read because its aggregate is advisory triage and must remain
 * bounded. Rows, rather than JSONB items, are paged with updatedAt/id ordering so equal completion
 * timestamps cannot drop or duplicate a row; offset paging is sufficient because creating a task
 * links the recommendation without removing its source row.
 */
export async function listTaskRecommendationsImpl(
  store: TaskStore,
  options?: { completeColumns?: ReadonlySet<string>; limit?: number; offset?: number },
): Promise<TaskRecommendationListPage> {
  const layer = store.asyncLayer!;
  const completeColumns = options?.completeColumns ?? await resolveProjectColumnsForRoles(store, ["complete"]);
  const rawLimit = options?.limit;
  const rawOffset = options?.offset;
  const limit = typeof rawLimit === "number" && Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : 50;
  const offset = typeof rawOffset === "number" && Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0;
  const columns = [...completeColumns];
  const liveFilter = columns.length === 0 ? undefined : and(
    taskProjectScope(layer),
    isNull(schema.project.tasks.deletedAt),
    inArray(schema.project.tasks.column, columns),
    isNotNull(schema.project.tasks.recommendations),
    sql`jsonb_array_length(${schema.project.tasks.recommendations}) > 0`,
  );
  /*
  FNXC:ArchivedRecommendations 2026-09-20-17:23:
  Cold entries are terminal recommendation sources too. Merge physical archive snapshots with live
  complete-role rows; a plain deleted row is intentionally absent because it has no snapshot.
  */
  const [liveRows, archivedEntries] = await Promise.all([
    liveFilter
      ? layer.db.select({ id: schema.project.tasks.id, title: schema.project.tasks.title, column: schema.project.tasks.column, updatedAt: schema.project.tasks.updatedAt, recommendations: schema.project.tasks.recommendations })
        .from(schema.project.tasks).where(liveFilter).orderBy(desc(schema.project.tasks.updatedAt), desc(schema.project.tasks.id))
      : Promise.resolve([]),
    listArchivedTaskEntries(layer.db, layer.projectId),
  ]);
  const rows = [
    ...liveRows.map((row) => ({
      id: row.id,
      title: row.title ?? undefined,
      column: row.column,
      updatedAt: row.updatedAt,
      recommendations: Array.isArray(row.recommendations) ? row.recommendations as TaskRecommendation[] : [],
    })),
    ...archivedEntries
      .filter((entry) => Array.isArray(entry.recommendations) && entry.recommendations.length > 0)
      .map((entry) => ({ id: entry.id, title: entry.title, column: "archived", updatedAt: entry.updatedAt, recommendations: entry.recommendations! })),
  ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
  const page = rows.slice(offset, offset + limit);
  const items: TaskRecommendationListItem[] = [];
  for (const row of page) {
    for (const recommendation of row.recommendations) {
      items.push({ taskId: row.id, taskTitle: row.title, taskColumn: row.column as TaskRecommendationListItem["taskColumn"], updatedAt: row.updatedAt, recommendation: recommendation as TaskRecommendation });
    }
  }
  const totalRowCount = rows.length;
  const returnedRowCount = page.length;
  return { items, rowOffset: offset, rowLimit: limit, returnedRowCount, totalRowCount, hasMore: offset + returnedRowCount < totalRowCount };
}
