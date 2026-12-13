/**
 * FNXC:CodeOrganization 2026-08-03-13:45:
 * routeGraphMergeFailureToRetry peeled from TaskExecutor (U4).
 *
 * FNXC:WorkflowMerge 2026-07-12-17:38:
 * FN-1165: never route implementation-incomplete merge failures to the merge requester.
 */
import {
  allowsAutoMergeProcessing,
  isPreMergeStepsNotRunRefusal,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  type TaskDetail,
  type TaskStore,
} from "@fusion/core";
import type { WorkflowGraphTaskRunResult } from "../workflows/workflow-graph-task-runner.js";
import type { PausedAbortProvenance } from "./paused-abort-provenance.js";
import { isGenericAbortProvenance } from "./paused-abort-provenance.js";
import { graphFailureValue } from "./graph-failure-pure.js";
import { MERGE_BOUNDARY_UNPROVEN_ERROR_PREFIX } from "../refusal-park-tokens.js";
import type { EngineRunContext } from "../util/run-audit.js";
import { executorLog } from "../logger.js";
import { MERGE_BOUNDARY_RECOVERY_VALUE, MERGE_BOUNDARY_UNPROVEN_VALUE } from "../workflows/workflow-merge-nodes.js";
import { emitMergeBoundaryUnprovenParked } from "./emit-merge-boundary-unproven-audit.js";
import type { MergeBoundaryRecoveryEvidence, WorkflowMergeBoundaryResult } from "./workflow-merge-boundary.js";
import { AUTO_MERGE_RETRY_REJECTED_PREFIX } from "../merge/stale-content-park.js";
import { isUnreachablePostMergeGateReason } from "../merge/auto-merge-finalization.js";
/*
FNXC:MergeWaitRefusal 2026-11-27-11:52: the wait-class deferral arm below, and the leaf that owns the
refusal literals it matches on.
*/
import { classifyMergeWaitRefusal, type MergeWaitRefusalClass } from "../merge/merge-wait-refusal.js";
import { recordMergeLaneDecline } from "../merge/merge-lane-decline-notice.js";
import { emitBoundedRunAudit } from "./emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";
import type { ActiveWorktreesMap } from "./worktree-ownership.js";

export type RouteGraphMergeFailureToRetryDeps = {
  store: TaskStore;
  getRunContextFor: (taskId: string) => EngineRunContext | undefined;
  mergeRequester?: ((taskId: string) => Promise<unknown>) | null;
  /*
  FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
  This seam's parameter type used to RESTATE the boundary's result shape locally, which meant a new
  field on the producer was invisible here — the deferral arm in this file could not exist while the
  local literal named only `task` and `blocked`. It now consumes the producer's own result type, so
  the router cannot drift from what `ensureWorkflowMergeBoundaryTask` actually answers.
  */
  ensureWorkflowMergeBoundaryTask: (
    live: TaskDetail,
    opts: { reason: string; nodeId: string; workflowId: string; runId: string },
  ) => Promise<WorkflowMergeBoundaryResult>;
  persistTokenUsage: (taskId: string) => Promise<void>;
  routeGraphFailureToExecutionResume?: (
    live: TaskDetail,
    failedNode: string,
    failureValue: string,
    resumeLanesMemo?: unknown,
    boundaryEvidence?: MergeBoundaryRecoveryEvidence,
  ) => Promise<boolean>;
  /*
  FNXC:WorktreeLiveness 2026-11-12-03:36 (RUFU-609):
  The executor's worktree-OWNERSHIP registry (taskId -> checkout paths). This router terminalizes three
  parks of its own, and a park that commits ends the run's ownership claim, so it must be able to release
  the entry exactly as `handle-graph-failure.ts` does — same committed-only rule: release only where the
  write is PROVEN landed (an in-reducer flag, never the call resolving), because a reducer that returned
  null wrote nothing and the taskId key may already belong to a replacement dispatch that re-registered
  through `addActiveWorktree`. Optional and optional-chained so hand-built deps literals (tests, other
  hosts) keep compiling and simply keep the binding; releasing the in-memory leg never exposes the
  checkout — the durable leg of `findActiveWorktreeOwner` still resolves the parked card's row.
  */
  activeWorktrees?: ActiveWorktreesMap;
};

const BIT_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 32000, 64000];

/*
FNXC:MergeWaitRefusal 2026-11-27-11:52:
The card's History line names the wait in the operator's terms. One sentence per wait class, keyed off
the closed enum — never the refusal prose, which is what made the old park unreadable (a card holding
real work for 10 hours whose only trace was `integration branch claim for … is held by RUFU-926`).
*/
function mergeWaitSentence(waitClass: MergeWaitRefusalClass): string {
  switch (waitClass) {
    case "integration-land-claim-busy":
      return "another card is inside its integration-landing burst on the shared branch";
    case "workspace-land-busy":
      return "a workspace sub-repo land is inside another task's critical section";
    case "workspace-dispatch-busy":
      return "the workspace merge dispatch lease is held by another task";
    case "workspace-dispatch-superseded":
      return "this pass lost its workspace merge dispatch lease and durable recovery owns the land";
    case "merge-enqueue-deferred":
      return "the merge pump already has this card queued or capacity-deferred in its single-flight pass";
    // FNXC:SlaveLaneScope 2026-12-13-10:15 (RUFU-1452): slave-scope deferral — the owner merges.
    case "merge-deferred-to-owner":
      return "this engine runs with an installed slave scope and never lands merges; the project owner's engine merges this card against its integration checkout";
  }
}

async function parkTaskFailed(
  store: TaskStore,
  taskId: string,
  errorMessage: string,
  runContext: EngineRunContext | undefined,
  capturedColumnMovedAt: string | undefined,
): Promise<{ handled: boolean; committed: boolean }> {
  /*
  FNXC:MergeRetryReliability 2026-08-26-14:00 (Greptile P1): the terminal park must
  survive transient store rejections (field: the GDPR-053 engine API hiccuped
  20-30s under planning load). Exponential backoff to ~63s total window; only a
  genuinely down store exhausts it.

  FNXC:MergeRetryReliability 2026-09-04-02:43:
  A retry can outlive an operator requeue after its first store rejection.
  Atomically fence the failed patch on columnMovedAt, which changes on every lane
  move, so this run settles without failing the replacement execution.

  FNXC:MergeRetryReliability 2026-08-26-14:40 (Greptile 4/5): on exhaustion, do NOT
  rethrow into handleGraphFailure's log-only catch — that reproduces the silent
  stranded-task report. Signal "not handled" (return false) so the graph-failure
  handler's own terminal park ("operator action required", durable when the store
  recovers) takes over and the operator sees the failure.

  FNXC:WorktreeLiveness 2026-11-12-03:36 (RUFU-609): "handled" is NOT "committed", and conflating them
  leaked a worktree-ownership claim. A resolved call is not a write: core's `updateTaskAtomicImpl` treats
  a reducer that returned null as a SUCCESSFUL no-op, so every declined park (deleted, already status-bearing,
  paused, user-paused, or a shifted columnMovedAt after an operator requeue) used to report the same true
  as a landed park. The return is therefore a two-field verdict: `handled` keeps the exact boolean above so
  both callers' routes are unchanged, and `committed` is set ONLY by the reducer branch that returns the
  failed patch. Callers release their ownership binding on `committed`, never on `handled`.
  */
  const backoffMs = BIT_BACKOFF_MS;
  let lastError: unknown;
  for (let attempt = 0; attempt < backoffMs.length; attempt += 1) {
    /*
    FNXC:WorktreeLiveness 2026-11-12-03:36 (RUFU-609): the committed flag is PER ATTEMPT, declared inside
    the loop body. Hoisted above the loop it would be left true by an attempt whose reducer ran but whose
    write then threw, and the next declined attempt would report a commit that never happened — the exact
    false-positive this field exists to avoid. The catch below still swallows that attempt and retries.
    */
    let committed = false;
    try {
      await store.updateTaskAtomic(taskId, (current) => {
        if (
          !current
          || current.deletedAt
          || current.status != null
          || current.paused
          || current.userPaused
          || (typeof capturedColumnMovedAt === "string"
            && typeof current.columnMovedAt === "string"
            && current.columnMovedAt !== capturedColumnMovedAt)
        ) return null;
        committed = true;
        return { status: "failed", error: errorMessage };
      }, runContext);
      return { handled: true, committed };
    } catch (error) {
      lastError = error;
      if (attempt < backoffMs.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, backoffMs[attempt]));
      }
    }
  }
  executorLog.error(
    `${taskId}: failed to persist failed status after ${backoffMs.length} attempts spanning ~63s: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
  return { handled: false, committed: false };
}


async function persistTokenUsageBestEffort(
  persist: (taskId: string) => Promise<void>,
  taskId: string,
): Promise<void> {
  /*
  FNXC:MergeRetryReliability 2026-08-26-14:50 (Greptile P1): token persistence must
  never block the terminal path. When the store is down it rejects like every other
  write; swallowing it keeps the park result (true/false) authoritative so the
  graph-failure handler's fallback can still run.
  */
  try {
    await persist(taskId);
  } catch (error) {
    executorLog.warn(
      `${taskId}: failed to persist token usage: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function routeGraphMergeFailureToRetry(
  deps: RouteGraphMergeFailureToRetryDeps,
  live: TaskDetail,
  result: WorkflowGraphTaskRunResult,
  abortProvenance: PausedAbortProvenance | undefined,
): Promise<boolean> {
    if (!deps.mergeRequester) return false;
    /* FNXC:WorkflowMerge 2026-07-12-17:38: FN-1165 defense in depth — implementation-incomplete merge graph failures must never reach the merge requester, because a no-branch task can otherwise be finalized as an intentional no-op. */
    if (graphFailureValue(result) === "implementation-incomplete") return false;
    const failedNode = result.visitedNodeIds[result.visitedNodeIds.length - 1] ?? "unknown";
    const message = `Workflow graph merge failure at node '${failedNode}' routed to bounded auto-merge retry${abortProvenance === "merge-seam" ? " after merge-seam abort" : isGenericAbortProvenance(abortProvenance) || abortProvenance === undefined ? " after benign pause/resume abort" : ""}`;
    executorLog.warn(`${live.id}: ${message}`);
    await deps.store.logEntry(live.id, message, undefined, deps.getRunContextFor(live.id));

    /*
    FNXC:MergeRetryReliability 2026-08-26-13:40 (Greptile P1): the boundary-try scope
    is exactly `ensureWorkflowMergeBoundaryTask` + the blocked-park path. A rejection
    here is a boundary-preparation failure: park visibly (AUTO_MERGE_RETRY_FAILED)
    instead of letting handleGraphFailure's method-level catch swallow it silently.
    Everything after — mergeRequester acceptance, token persistence — must NOT be
    classified by this catch, or an accepted merge could be misparked as failed
    (2026-08-26 Greptile "Accepted merge marked failed").
    */
    let mergeBoundary: Awaited<ReturnType<RouteGraphMergeFailureToRetryDeps["ensureWorkflowMergeBoundaryTask"]>> | undefined;
    try {
      /*
      FNXC:MergeRetryReliability 2026-08-26-14:20 (Greptile 3/5): a transient
      boundary-preparation rejection must not terminally fail the task. Retry with
      the same exponential backoff as the park (field window: GDPR-053 API hiccups
      of 20-30s are the norm under planning load); only a persistent outage is
      deemed terminal and parked visibly.
      */
      let firstBoundaryError: unknown;
      for (let attempt = 0; attempt < BIT_BACKOFF_MS.length; attempt += 1) {
        try {
          mergeBoundary = await deps.ensureWorkflowMergeBoundaryTask(live, {
            reason: "workflow-merge-retry-boundary",
            nodeId: failedNode,
            workflowId: result.context?.["workflow:id"] as string | undefined ?? "workflow-graph",
            runId: deps.getRunContextFor(live.id)?.runId ?? "graph-merge-retry",
          });
          break;
        } catch (error) {
          firstBoundaryError ??= error;
          if (attempt < BIT_BACKOFF_MS.length - 1) {
            executorLog.warn(`${live.id}: boundary preparation rejected (${error instanceof Error ? error.message : String(error)}); retrying`);
            await new Promise((resolve) => setTimeout(resolve, BIT_BACKOFF_MS[attempt]));
          }
        }
      }
      if (mergeBoundary === undefined) {
        throw firstBoundaryError;
      }
      /*
      FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
      A ready-lane card is a DEFERRAL, not a rejection — the same shape RUFU-276 established for the
      not-run refusal, for the same reason: terminalizing a refusal whose remedy belongs to another
      lane manufactures an immortal card.

      Before this arm the boundary's transition refusal was indistinguishable from an outage: the
      store rejects `ready → review/merge` because the durable table gives a hold column exactly two
      exits (WIP — the scheduler's alone — and intake), that error escaped `ensureWorkflowMergeBoundaryTask`,
      the boundary-try loop above retried it four times as if it were transient, and the exhausted
      loop landed on the `AUTO_MERGE_RETRY_FAILED:` park below: a merge failure written over a
      lane-ownership fact, `status:"failed"`, retry budget burned, and no lane able to act on it.

      So: request no merge, write nothing to `status`/`error`/`mergeRetries`, burn no budget, and
      release nothing — the card stays ready-lane and status-null, which is precisely the state the
      ready-lane release sweep admits, and it re-enters at its own graph pin when a slot frees. The
      durable explanation is the boundary's own deduped History line; a second line here would be a
      second writer for one fact.
      */
      if (mergeBoundary.seamDeferred) {
        await persistTokenUsageBestEffort(deps.persistTokenUsage, live.id);
        return true;
      }
      /*
      FNXC:WorkflowMerge 2026-08-20-00:50:
      FN-9157 forbids a bounded retry from repeating an unprovable boundary check.
      Park visibly so the existing failed-status lease rule releases overlapping
      work, rather than silently retaining an in-review blocker.
      */
      if (mergeBoundary.blocked) {
        const { reason, code, missingInstanceCount, evidence } = mergeBoundary.blocked;
        /*
        FNXC:WorkflowMergeRecovery 2026-09-20-18:37:
        Retry-boundary admission must take the identical fenced remediation path
        as direct merge admission. Recheck never calls mergeRequester while the
        proof is absent; if no resolved owner can resume, preserve the existing
        terminal fail-closed path below.
        */
        if (await deps.routeGraphFailureToExecutionResume?.(live, failedNode, MERGE_BOUNDARY_RECOVERY_VALUE, undefined, evidence)) {
          await deps.store.logEntry(live.id, `Workflow merge boundary retry scheduled evidence recovery: ${reason}`, undefined, deps.getRunContextFor(live.id));
          await persistTokenUsageBestEffort(deps.persistTokenUsage, live.id);
          return true;
        }
        const settings = typeof deps.store.getSettings === "function"
          ? await deps.store.getSettings().catch(() => undefined)
          : undefined;
        /*
        FNXC:WorkflowMergeRecovery 2026-09-21-11:07:
        A recovery refusal for an operator auto-merge hold is not missing ownership.
        Keep that review card terminal-until-human-control: the retry router must not
        convert an `autoMerge:false` hold into a failed merge-boundary park.
        */
        /*
        FNXC:WorkflowMergeRecovery 2026-09-21-11:22:
        Recovery can decline after its fenced claim observes a newly enabled human-control hold.
        Re-read the durable row before the fallback decision and repeat the hold predicate in
        the terminal reducer so a stale retry cannot turn an operator's autoMerge:false card
        into a merge-boundary failure or overwrite its continuation.
        */
        const current = typeof deps.store.getTask === "function"
          ? await deps.store.getTask(live.id).catch(() => undefined)
          : live;
        if (
          !current
          || current.deletedAt
          || current.paused
          || current.userPaused
          || current.autoMerge === false
          || (settings && !allowsAutoMergeProcessing(current, settings))
        ) {
          await deps.store.logEntry(live.id, `Workflow merge boundary retry is held for human control: ${reason}`, undefined, deps.getRunContextFor(live.id));
          await persistTokenUsageBestEffort(deps.persistTokenUsage, live.id);
          return true;
        }
        await deps.store.logEntry(live.id, `Workflow merge boundary retry parked task: ${reason}`, undefined, deps.getRunContextFor(live.id));
        let parked = false;
        /*
        FNXC:MergeRetryReliability 2026-09-04-03:01:
        Boundary preparation awaits work after its initial task read, so an operator
        can requeue before a blocked result returns. Fence this terminal write on the
        same lane-move identity and parkability rules as the bounded retry writer;
        the stale graph failure must not overwrite the replacement execution.
        */
        await deps.store.updateTaskAtomic(live.id, (current) => {
          if (
            !current
            || current.deletedAt
            || current.status != null
            || current.paused
            || current.userPaused
            || current.autoMerge === false
            || (settings && !allowsAutoMergeProcessing(current, settings))
            || (typeof live.columnMovedAt === "string"
              && typeof current.columnMovedAt === "string"
              && current.columnMovedAt !== live.columnMovedAt)
          ) return null;
          parked = true;
          return {
            status: "failed",
            error: `${MERGE_BOUNDARY_UNPROVEN_ERROR_PREFIX}: ${reason}`,
          };
        }, deps.getRunContextFor(live.id));
        const outcome = parked ? "parked" as const : "already-terminal" as const;
        /*
        FNXC:WorktreeLiveness 2026-11-12-03:36 (RUFU-609): this is the retry-boundary twin of the
        graph-terminal merge arm — the same task:merge-boundary-unproven-parked audit surface, told apart
        only by its source enum — so it releases the same way. `parked` is the in-reducer flag set only on
        the branch that returned the failed patch, i.e. a committed verdict, NOT "the call resolved": a
        reducer declined by deletedAt / a live status / a pause / autoMerge:false / a shifted
        columnMovedAt wrote nothing, that row belongs to another disposition (often a replacement dispatch
        re-registered under this same taskId key), and a stale delete would evict its live binding.
        */
        if (parked) deps.activeWorktrees?.delete(live.id);
        /*
        FNXC:RunAudit 2026-08-20-02:00:
        FN-9168 records exactly one terminal merge-boundary-unproven park here. The boundary
        helper's blocked return is not a park and remains silent; its bounded audit seam contains
        failure and hangs, so telemetry cannot delay or alter this terminal write or return path.
        */
        await emitMergeBoundaryUnprovenParked(deps.store, {
          taskId: live.id,
          nodeId: failedNode,
          failureValue: MERGE_BOUNDARY_UNPROVEN_VALUE,
          source: "retry-boundary",
          reasonCode: code,
          missingInstanceCount,
          priorColumn: live.column,
          priorStatus: live.status,
          outcome,
          runId: deps.getRunContextFor(live.id)?.runId,
        });
        await persistTokenUsageBestEffort(deps.persistTokenUsage, live.id);
        return true;
      }
    } catch (boundaryError) {
      const reason = boundaryError instanceof Error ? boundaryError.message : String(boundaryError);
      try {
        await deps.store.logEntry(
          live.id,
          `Bounded auto-merge retry failed during boundary preparation; parking task for human intervention: ${reason}`,
          undefined,
          deps.getRunContextFor(live.id),
        );
      } catch {
        // best-effort telemetry; the durable park below is what matters
      }
      const park = await parkTaskFailed(
        deps.store,
        live.id,
        `AUTO_MERGE_RETRY_FAILED: ${reason}`,
        deps.getRunContextFor(live.id),
        live.columnMovedAt,
      );
      /*
      FNXC:WorktreeLiveness 2026-11-12-03:36 (RUFU-609): release on `park.committed`, never on
      `park.handled` — the local is deliberately NOT named `parked`, which means committed at the CAS
      above. A boundary-preparation park that was DECLINED (the card was requeued, paused, or already
      status-bearing) still reports handled, because the run's route is over, but it owns no verdict on
      the row and must leave the ownership claim to whoever took the card.
      */
      if (park.committed) deps.activeWorktrees?.delete(live.id);
      await persistTokenUsageBestEffort(deps.persistTokenUsage, live.id);
      return park.handled;
    }

    /*
    FNXC:MergeRetryReliability 2026-08-26-12:56 (review): only mergeRequester
    rejections mean "the retry itself was refused" — a resolved requester is an
    accepted merge, and token persistence must not mispark it.
    */
    let mergeRequestRejected = false;
    let mergeRequestRejection: unknown;
    try {
      const mergeResult = await deps.mergeRequester(mergeBoundary.task.id);
      /*
      FNXC:MergeRetryAdmission 2026-09-20-02:17:
      A fulfilled callback is not evidence that ProjectEngine accepted work into its
      serialized merge lifecycle. The retry seam must require the canonical merge
      result: either a confirmed merge or the explicit no-op/manual-review hold.
      Undefined and partial callback results previously made the graph report a
      retry while no queue owner, status, or retry counter existed.
      */
      if (
        !mergeResult
        || typeof mergeResult !== "object"
        || (!(mergeResult as { merged?: unknown }).merged
          && (mergeResult as { noOp?: unknown }).noOp !== true)
      ) {
        const reason = typeof mergeResult === "object" && mergeResult !== null
          && typeof (mergeResult as { error?: unknown; reason?: unknown }).error === "string"
          ? (mergeResult as { error: string }).error
          : typeof mergeResult === "object" && mergeResult !== null
            && typeof (mergeResult as { reason?: unknown }).reason === "string"
            ? (mergeResult as { reason: string }).reason
            : "merge requester resolved without an admitted merge result";
        throw new Error(reason);
      }
    } catch (error) {
      mergeRequestRejected = true;
      mergeRequestRejection = error;
    }
    if (!mergeRequestRejected) {
      await persistTokenUsageBestEffort(deps.persistTokenUsage, live.id);
      return true;
    }

    /*
    FNXC:MergeRetryReliability 2026-08-26-11:30 (GDPR-053 field report):
    A rejected mergeRequester used to be swallowed with only an executorLog.warn:
    the task stayed in whatever lane it was in (often in-review) with no status and
    no error, so nothing ever retried the merge and the card sat silently for hours.
    Field evidence: a task whose status was `needs-replan` when the retry fired got
    `task is marked 'needs-replan'` from getTaskMergeBlocker via onMerge; the rejection
    vanished into a broad catch and the board looked healthy while work was stranded.

    Park the task visibly instead: mark it failed with the underlying rejection as the
    error so the existing failed-status lease rule releases overlapping work and the
    operator sees exactly why the auto-merge retry gave up — same contract as the
    FN-9157 blocked-park path above.

    FNXC:MergeRetryReliability 2026-08-26-12:50 (review): the durable park must not be
    skipped because telemetry failed. Log write is best-effort; the status write runs
    unconditionally with its own bounded retry.
    */
    const reason = mergeRequestRejection instanceof Error ? mergeRequestRejection.message : String(mergeRequestRejection);

    /*
    FNXC:MergeRetryReliability 2026-09-22-22:12 (RUFU-276):
    A not-run refusal is a DEFERRAL, not a rejection. The merge door refuses with
    `PreMergeStepsNotRunError` (`Cannot merge <id>: task has enabled pre-merge workflow steps that
    never ran`) precisely because the FN-9191 contract wants the gate to run first — ProjectEngine's
    queue arm `continue`s for the same error. Terminalizing it here contradicted that contract and
    produced an immortal card: the `AUTO_MERGE_RETRY_REJECTED:` + `status:"failed"` park is invisible
    to every repair lane, because the visible recovery candidate requires `status != failed` and the
    stall projection reads the composed `task is marked 'failed': …` blocker as a generic
    `merge-blocker`. Field evidence: RUFU-225 sat 5.3 days in review with a fingerprint-backed
    reviewer APPROVE, zero repair rows and zero notifications.

    Deferring writes nothing to `status`/`error`/`mergeRetries` and burns no retry budget: the card
    stays review-lane, status-null, where `classifyMergeSweepAdmission`'s gates fence keeps it out of
    the queue and the unrun-gate reroute lane (`routeUnrunPreMergeGateBackToReview`, which admits the
    exact-equality canonical blocker) owns the next attempt. Both rejection arms land here — the
    thrown `PreMergeStepsNotRunError` and the fulfilled-but-not-admitted arm that rethrows the queue's
    `error`/`reason` string — so one wrap-aware classification covers both; the exact-equality
    predicate would miss both spellings. Generic rejections keep the GDPR-053 visible park verbatim.
    Telemetry is the bounded FN-9175 seam with ids/counts/fixed enums only; no blocker prose.
    */
    if (isPreMergeStepsNotRunRefusal(reason)) {
      try {
        await deps.store.logEntry(
          live.id,
          `Bounded auto-merge retry deferred: an enabled required pre-merge gate has no result (${reason}). No terminal park is written; the unrun-gate reroute lane owns the next attempt.`,
          undefined,
          deps.getRunContextFor(live.id),
        );
      } catch {
        // best-effort telemetry; writing no task-row state is the whole point of this branch.
      }
      await emitBoundedRunAudit(deps.store, {
        taskId: live.id,
        agentId: "executor",
        runId: deps.getRunContextFor(live.id)?.runId ?? generateSyntheticRunId("merge-unrun-gate-retry-deferred", live.id),
        domain: "database",
        mutationType: "task:merge-unrun-gate-retry-deferred",
        target: live.id,
        metadata: {
          taskId: live.id,
          nodeId: failedNode,
          source: "merge-retry",
          outcome: "deferred",
        },
      });
      await persistTokenUsageBestEffort(deps.persistTokenUsage, live.id);
      return true;
    }

    /*
    FNXC:UnreachableGateNoticeBounded 2026-11-06-10:15 (RUFU-408):
    A post-merge gate that CANNOT be re-seeded is a human decision, not a merge attempt that failed. RUFU-370
    appended its bracketed terminal marker (`POST_MERGE_GATE_UNREACHABLE_MARKER`, owned by
    `merge/auto-merge-finalization.ts`) precisely so this seam could tell the two apart, but the marker was
    never consumed here, so a terminal refusal fell through to the GDPR-053 park:
    `AUTO_MERGE_RETRY_REJECTED:` + `status:"failed"` after retrying a refusal whose inputs cannot change.
    SANE-452 was found in exactly that state - merge confirmed and landed, `in-review` / `failed`, with the
    refusal restating every ~28 s.

    Same deferral contract as the RUFU-276 not-run arm above, for the same reason: writing no
    `status`/`error` and spending no retry budget keeps the card review-lane and status-null, where the
    review-stall/wedge authority still counts it as a stalled wait and an operator's bypass or workflow fix
    can act on it. A terminal park is invisible to both - the recovery candidate filter requires
    `status != failed`, so the card becomes unrepairable by the very act of parking it.

    Same telemetry shape as that arm too, deliberately: one row on the existing `task:merge-unrun-gate-
    retry-deferred` type under a distinct fixed `outcome`, through the FN-9175 bounded seam, ids and fixed
    enums only. A deferral that writes no row anywhere is the unanswerable "why did auto-merge stop?" question
    RUFU-276 was filed about; the refusal sentence stays out of the row and lives on the card's History line.
    */
    if (isUnreachablePostMergeGateReason(reason)) {
      try {
        await deps.store.logEntry(
          live.id,
          `Bounded auto-merge retry deferred: the required post-merge evidence gate cannot be re-seeded (${reason}). No terminal park is written and no retry budget is spent; this card needs an operator decision - bypass the gate or give the workflow a post-merge node that can run.`,
          undefined,
          deps.getRunContextFor(live.id),
        );
      } catch {
        // best-effort telemetry; writing no task-row state is the whole point of this branch.
      }
      await emitBoundedRunAudit(deps.store, {
        taskId: live.id,
        agentId: "executor",
        runId: deps.getRunContextFor(live.id)?.runId ?? generateSyntheticRunId("merge-unrun-gate-retry-deferred", live.id),
        domain: "database",
        mutationType: "task:merge-unrun-gate-retry-deferred",
        target: live.id,
        metadata: {
          taskId: live.id,
          nodeId: failedNode,
          source: "merge-retry",
          outcome: "post-merge-gate-unreachable",
        },
      });
      await persistTokenUsageBestEffort(deps.persistTokenUsage, live.id);
      return true;
    }

    /*
    FNXC:MergeWaitRefusal 2026-11-27-11:52 (measured on RUFU-1038 and RUFU-670):
    A refusal that means "another card is inside its write burst" or "this card is already in the
    single-flight pump" is a WAIT, and the auto-merge pump says so on its own branch — it consumes no
    `mergeRetries` and writes no `status`/`error` (RUFU-1148). The pump never reaches that ladder when
    the request carries a resolver, which is always true for the graph's `merge` seam: it early-returns
    with `rejectMergeResolvers(...)` and the same wait lands here as a rejection. Measured on RUFU-1038,
    sixteen seconds apart on one card: 01:45:45 `Merge deferred: RUFU-926 is inside its
    integration-landing burst … (no merge retry consumed)` and 01:46:01 `Bounded auto-merge retry request
    rejected; parking task for human intervention: integration branch claim for
    integration-land:root:main is held by RUFU-926`. The card then held a branch, worktree and lease
    `failed` for ~10 hours behind a claim row that had already been released; RUFU-670 is the second
    producer (`Merge enqueue rejected for RUFU-670`, from `internalEnqueueMerge` declining).

    Same contract as the RUFU-276 arm above, generalized over the wait classes: a deferral writes no
    `status`, no `error`, no `mergeRetries` and burns no budget, and it does not move the card. The card
    stays review-lane and status-null, which is precisely the shape the periodic merge sweep
    (`classifyMergeSweepAdmission`) admits again, so the next attempt needs no new owner. The refusal
    sentence stays on the card's History line; the audit row carries ids and fixed enums only, and the
    lease key is deliberately excluded because it embeds a branch name.
    */
    const wait = classifyMergeWaitRefusal(
      reason,
      mergeRequestRejection instanceof Error ? mergeRequestRejection.name : undefined,
    );
    if (wait) {
      const holderClause = wait.holderTaskId ? ` behind ${wait.holderTaskId}` : "";
      const waitLine = `Bounded auto-merge retry deferred: ${mergeWaitSentence(wait.class)}${holderClause} — the merge was not refused and no merge retry was consumed; the periodic merge sweep owns the next attempt.`;
      try {
        const logOnce = (deps.store as unknown as {
          logEntryOnce?: (id: string, opts: {
            action: string;
            outcome: string;
            dedupeKey: string;
            windowMs: number;
          }) => Promise<unknown>;
        }).logEntryOnce;
        if (typeof logOnce === "function") {
          await logOnce.call(deps.store, live.id, {
            action: waitLine,
            outcome: "MergeWaitRefusalDeferred",
            // A new holder (or a new wait class on the same card) is new information; the same wait
            // repeating across sweep passes is not, and one line per pass buries the card's History.
            dedupeKey: `merge-wait-refusal:${wait.class}:${wait.holderTaskId ?? "none"}`,
            windowMs: WEDGE_RENOTIFY_COOLDOWN_MS,
          });
        } else {
          await deps.store.logEntry(live.id, waitLine, undefined, deps.getRunContextFor(live.id));
        }
      } catch {
        // best-effort narration; writing no task-row state is the whole point of this branch.
      }
      await emitBoundedRunAudit(deps.store, {
        taskId: live.id,
        agentId: "executor",
        runId: deps.getRunContextFor(live.id)?.runId ?? generateSyntheticRunId("merge-wait-retry-deferred", live.id),
        domain: "database",
        mutationType: "task:merge-wait-retry-deferred",
        target: live.id,
        metadata: {
          taskId: live.id,
          nodeId: failedNode,
          source: "merge-retry",
          outcome: "deferred",
          waitClass: wait.class,
          holderTaskId: wait.holderTaskId,
        },
      });
      await persistTokenUsageBestEffort(deps.persistTokenUsage, live.id);
      return true;
    }

    /*
    FNXC:MergeLaneDecline 2026-11-24-20:29 (RUFU-604):
    The refusal becomes a record BEFORE the park, so the card cannot be read as anything but refused. This
    lane's refusal used to be a log line plus an error string, and RUFU-558's review work item closed
    `succeeded` four seconds after it was written; a green that has to coexist with a named, open decline on
    the same card is a different kind of claim than one that overwrites a silence.
    */
    await recordMergeLaneDecline({ store: deps.store, task: live, reason, runContext: deps.getRunContextFor(live.id) })
      .catch(() => undefined);
    try {
      await deps.store.logEntry(
        live.id,
        `Bounded auto-merge retry request rejected; parking task for human intervention: ${reason}`,
        undefined,
        deps.getRunContextFor(live.id),
      );
    } catch {
      // best-effort telemetry; the durable park below is what matters
    }
    const park = await parkTaskFailed(
      deps.store,
      live.id,
      `${AUTO_MERGE_RETRY_REJECTED_PREFIX} ${reason}`,
      deps.getRunContextFor(live.id),
      live.columnMovedAt,
    );
    /*
    FNXC:WorktreeLiveness 2026-11-12-03:36 (RUFU-609): same handled-vs-committed rule as the
    AUTO_MERGE_RETRY_FAILED park above: only the reducer branch that wrote the failed patch ends the
    ownership claim. The RUFU-276 not-run deferral arm upstream of this line writes no status/error at all
    and therefore releases nothing.
    */
    if (park.committed) deps.activeWorktrees?.delete(live.id);
    await persistTokenUsageBestEffort(deps.persistTokenUsage, live.id);
    return park.handled;
}
