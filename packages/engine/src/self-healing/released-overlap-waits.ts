import {
  columnsWithFlag,
  isRecoverableOverlapWaitFailure,
  allowsAutoMergeProcessing,
  resolveEffectiveAutoMerge,
  createWorkflowResolutionPass,
  type LifecycleColumns,
  type Task,
  type TaskStore,
  type WorkflowIr,
  type WorkflowSelectionCache,
} from "@fusion/core";
import { createLogger } from "../logger.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";

const log = createLogger("self-healing");

/*
FNXC:OverlapWaitRelease 2026-11-04-02:15 (RUFU-373):
Which lanes this sweep may resume a wait from, derived from COLUMN TRAITS rather than from any id.

A bounded acquisition park lands in the workflow's rebound/Hold dwell lane, not in WIP. The old gate
(`current.column === lanes?.wip`) therefore refused the resume exactly where the park lives, and it did so
while the resumed predecessor had ALREADY landed — the "stays failed forever" half of SANE-436 / ROZV-197.

The dwell lane's column id is `todo` on every builtin coding board (its NAME is "Planning", which is why an
id read is not a lane read) and an arbitrary string on a custom board, so membership is computed from the
workflow IR's traits: the WIP lane plus every Hold and intake column. `Hold` is deliberately NOT unique —
`resolveLifecycleColumns` resolves it FIRST-MATCH, so `lanes.hold` names one column on a board that may
declare several, and a single-id comparison would silently under-cover. `columnsWithFlag` is the only
read that returns the whole class.

Review and complete lanes gain no authority here: a wait is released where it waits, and a move out of a
review lane is a different authority (see the lifecycle-containment rule in AGENTS.md). An unresolvable
workflow vocabulary resumes nothing — it fails closed rather than guessing a lane.
*/
export function overlapWaitResumeLaneIds(
  lanes: LifecycleColumns | undefined,
  ir: WorkflowIr | undefined,
): Set<string> {
  const accepted = new Set<string>();
  if (lanes?.wip) accepted.add(lanes.wip);
  // Non-unique flags are enumerated, never first-matched: Hold and intake can each name several columns.
  for (const flag of ["hold", "intake"] as const) {
    for (const columnId of ir ? columnsWithFlag(ir, flag) : []) accepted.add(columnId);
  }
  return accepted;
}

/*
FNXC:OverlapWaitRelease 2026-09-17-06:29:
Run on startup and maintenance, including failed WIP whose visible blocker was already cleared.
Only idle missing-delivery or superseded-owner failures resume; completed steps and the current lane remain intact.
Repairing an indicator is metadata cleanup, not authorization to resume a paused or human-owned card.
*/
/*
FNXC:OverlapWaitSynchronization 2026-11-14-16:20 (RUFU-1028):
How long the release sweep will wait for the episode table before continuing without it. Deliberately small,
for an asymmetric reason: missing this source costs one candidate until the next pass, while waiting on it
costs every release in the current pass.
*/
const PENDING_EPISODE_READ_BOUND_MS = 2_000;

export async function reconcileReleasedOverlapWaits(
  store: TaskStore,
  isTaskLive: (task: Task) => boolean,
  onReleased?: (releases: readonly { taskId: string; blockerId: string }[]) => void | Promise<void>,
): Promise<number> {
  if (typeof store.reconcileTaskOverlapWaits !== "function") return 0;
  const settings = await store.getSettings();
  if (settings.globalPause || settings.enginePaused) return 0;
  let count = 0;
  /*
   * FNXC:OverlapWaitRelease 2026-11-04-02:15 (RUFU-373): the lane set needs the task's workflow IR, and this
   * loop runs over the whole board on startup and on every maintenance batch. The caches are per-sweep, so a
   * revision published mid-sweep is re-read by the next one rather than pinned process-wide.
   */
  const irCache = new Map<string, WorkflowIr>();
  const selectionCache: WorkflowSelectionCache = new Map();
  /*
  FNXC:ExecutionReArmCeiling 2026-11-14-16:20 (RUFU-1028):
  A fourth candidate shape, read from the episode table rather than from the row. A warm-worktree reuse refusal
  writes no `overlapBlockedBy`, and its `error` sentence is wiped by the merge reset and by the re-arm's own
  post-seed update — so a card waiting purely on another card's delivered files matched none of the three
  existing disjuncts and no sweep ever looked at it. RUFU-896's hold is inert against that shape until this
  arm exists, which is why the candidate test grows rather than the prose predicate widening.

  One query per pass, and feature-detected: a store without the read (a fake, or a non-pg layer whose reader
  throws) keeps today's three disjuncts instead of losing the whole sweep.
  */
  let pendingEpisodeTaskIds = new Set<string>();
  if (typeof store.listPendingOverlapWaitTaskIds === "function") {
    // ITS OWN WALL CLOCK, not the sweep's. Awaiting this read unbounded let one hanging registry wedge every
    // overlap release in the pass — including the three sources that never asked the registry anything (a test
    // caught the sweep never returning). The source is additive, so giving up costs one candidate next pass;
    // waiting forever costs the whole sweep.
    let readTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const attempt = Promise.resolve(store.listPendingOverlapWaitTaskIds()).then((ids) =>
        Array.isArray(ids) ? ids : ([] as string[]),
      );
      const bound = new Promise<string[]>((resolve) => {
        readTimer = setTimeout(() => resolve([]), PENDING_EPISODE_READ_BOUND_MS);
        readTimer.unref?.();
      });
      pendingEpisodeTaskIds = new Set(await Promise.race([attempt.catch(() => [] as string[]), bound]));
    } finally {
      if (readTimer) clearTimeout(readTimer);
    }
  }
  // FNXC:ListTasksExcludeLog 2026-10-12-16:20 (RUFU-615 tranche 4): this scan never reads task log or markers (no non-logger `.log` token in the file), so `slim` must not pay for hydrating the whole board's log. See list-tasks-slim-excludes-log.test.ts.
  /*
  FNXC:WorkflowResolutionReadAmplification 2026-11-29-20:50 (RUFU-588):
  THE SECOND DEMONSTRATION OF THE HALF-THREADED CACHE. This loop owned BOTH caches and used only one of
  them: the lane resolution below passed `irCache` and left `selectionCache` behind, while the very next line
  passed both. So every overlap-wait candidate paid a fresh `task_workflow_selection` SELECT for the lane
  question, and the cache the sweep had already created for exactly that purpose answered nothing. The
  candidate set is now collected first and resolved through ONE pass, which is what makes the bound a
  property of the sweep rather than of how many cards happen to be waiting.
  */
  const boardTasks = await store.listTasks({ includeArchived: false, slim: true, excludeLog: true });
  const candidates = boardTasks.filter((task) => !(task.deletedAt
    || (!task.overlapBlockedBy && !task.blockedBy && !isRecoverableOverlapWaitFailure(task.error)
      && !pendingEpisodeTaskIds.has(task.id))));
  const resolutionPass = await createWorkflowResolutionPass(
    store,
    candidates.map((task) => task.id),
    { irCache, selectionCache },
  );
  for (const task of candidates) {
    try {
      const lanes = await resolutionPass.lanesFor(task.id);
      const ir = await resolutionPass.irFor(task.id);
      const resumeLaneIds = overlapWaitResumeLaneIds(lanes, ir);
      const result = await store.reconcileTaskOverlapWaits(task.id, {
        resumeIf: (current) => resumeLaneIds.has(current.column) && !isTaskLive(current)
          && !current.checkedOutBy && !current.paused && !current.userPaused
          && resolveEffectiveAutoMerge(current, settings) !== false && allowsAutoMergeProcessing(current, settings),
      });
      if (result.cancelledCount || result.resumed || result.clearedBlockerIds.length || result.retiredCount || result.dischargedCount) count++;
      /*
      FNXC:OverlapWaitRelease 2026-12-02-01:53 (RUFU-1232 — a discharged terminal holder reports on the same event):
      A discharge is the terminal-holder sibling of a retirement: the wait ended because its holder can never
      answer it, not because a delivery landed. Same reasoning RUFU-1132 used for retirement — one event answers
      "how many waits ended, and by which lane" — and the same rule about metadata: ids, counts and the fixed
      `source` facet, because this pass ran neither the overlap analysis nor the Git freshness probe. The
      `phase` facet is the one addition a reader needs here: `ready` retained unsettled delivery evidence, while
      `cancelled` had nothing concrete to retain.
      */
      if (result.dischargedCount) void emitBoundedRunAudit(store, {
        taskId: task.id,
        agentId: "self-healing",
        runId: `overlap-wait-discharge:${task.id}:${result.dischargedBlockerIds.join(",")}`,
        domain: "database",
        mutationType: "task:overlap-wait-released",
        target: task.id,
        metadata: {
          taskId: task.id,
          blockerTaskIds: result.dischargedBlockerIds,
          episodeCount: result.dischargedCount,
          source: "terminal-discharge",
        },
      });
      /*
      FNXC:OverlapWaitRelease 2026-11-23-21:45 (RUFU-1132):
      A retired obligation is a release, so it reports on the event the consuming path already uses. Reusing
      `task:overlap-wait-released` rather than inventing a name is what keeps "how many waits ended, and by which
      lane" one query; the lane is told by the `source` facet, not by a new event.

      The metadata is deliberately a SUBSET of the consuming lane's row plus that facet. The consuming gate emits
      `commonFileCount`, `decision` and `freshness` because it just ran the overlap analysis and the Git freshness
      probe; this healing pass ran neither, so naming those keys here would record a measurement that never
      happened - the same false-green shape as a verification gate reporting `pass` for a suite it never ran.
      Ids, counts and the fixed source facet are everything this pass actually observed. Paths, prompt text, error
      prose and delivery content never enter the row.
      */
      if (result.retiredCount) void emitBoundedRunAudit(store, {
        taskId: task.id,
        agentId: "self-healing",
        runId: `overlap-wait-retirement:${task.id}:${result.retiredBlockerIds.join(",")}`,
        domain: "database",
        mutationType: "task:overlap-wait-released",
        target: task.id,
        metadata: {
          taskId: task.id,
          blockerTaskIds: result.retiredBlockerIds,
          episodeCount: result.retiredCount,
          source: "obligation-retirement",
        },
      });
      if (result.clearedBlockerIds.length) await onReleased?.(result.clearedBlockerIds.map((blockerId) => ({ taskId: task.id, blockerId })));
    } catch (error) {
      log.warn(`Overlap recovery deferred for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return count;
}
