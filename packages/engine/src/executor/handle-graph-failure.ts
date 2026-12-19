/**
 * FNXC:CodeOrganization 2026-08-03-15:00:
 * handleGraphFailure peeled from TaskExecutor (U4).
 *
 * Terminal failure sink for a graph run: honor blocked parks, route recoverable
 * failures (worktree/session/remediation/resume), and park the task visibly when
 * no recovery path applies — never leave a failed graph invisible in in-progress.
 */
import { join } from "node:path";
import { readFile, rm, writeFile } from "node:fs/promises";
import type { Task, TaskStore, WorkflowIr, WorkflowReviewFinding } from "@fusion/core";
import {
  resolveWorktreePathReservationDirectory,
  nonExecutableDuplicateRedirectReason,
  resolveExplicitDuplicateMarker,
  resolveConsecutiveToolFailureRetryBackoffMs,
  resolveConsecutiveToolFailureThreshold,
  resolveExecutorEscalationTarget,
  resolveLifecycleColumns,
  resolveMaxConsecutiveToolFailureRetries,
  hasScheduledReviewRemediationWork,
  hasPendingRemediationWork,
  isVerdictLessFailedGateRow,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  resolveReboundTarget,
  resolveStepReopenPolicy,
  resolveWorkflowIrForTask,
  resolvePreMergeGateForTask,
  TransitionRejectionError,
  WORKFLOW_DRIFT_PARK_MESSAGE,
  isWorkflowDriftParkError,
  /* FNXC:ReviewGatePark 2026-12-10-11:55 (RUFU-1405): the producer writes the core-owned literal; the closure-discharge matcher in `merge/task-merge.ts` consumes the same export, so neither side can re-type the sentence into drift. */
  REVIEW_GATE_REMEDIATION_UNSCHEDULED_PARK_PREFIX,
} from "@fusion/core";
import {
  BRANCH_WRITE_PROVENANCE_FAILURE_VALUE,
  PLAN_REVIEW_PROVIDER_FAILURE_HOLD_VALUE,
  WORKFLOW_DRIFT_PARK_CONTEXT_KEY,
} from "../workflows/workflow-graph-executor.js";
import { DEPENDENCY_BOOTSTRAP_CONFIGURATION_REQUIRED_VALUE } from "../errors/transient-error-detector.js";
import type { WorkflowGraphTaskRunResult } from "../workflows/workflow-graph-task-runner.js";
import { isRequiredArtifactReadFailedValue, parseRequiredArtifactMissingValue } from "../execution/required-workflow-artifacts.js";
import { getPromptPath } from "../execution/spec-staleness.js";
/*
FNXC:PlanArtifactIntegrity 2026-11-13-05:10 (RUFU-693):
A zero-step plan is re-planned through the SAME primitive Plan Review REVISE uses. Importing it here is
the point: a second move authority would be the bug this card exists to remove.
*/
import { moveTaskToReplanColumn, type ReplanMoveContainedResult } from "../execution/replan-target.js";
import { resolveWorktreesDir } from "../worktree/worktree-paths.js";
import { pinnedWorktreePathForTask } from "../worktree/worktree-pinning.js";
import { executorLog } from "../logger.js";
import { generateSyntheticRunId, type EngineRunContext } from "../util/run-audit.js";
import { emitBoundedRunAudit } from "./emit-bounded-run-audit.js";
/*
FNXC:ReviewRemediationDiagnosticDelivery 2026-12-18-19:05 (RUFU-902):
The park diagnostic write goes through the same bounded ladder as the producer witness write, so a
throwing sink can no longer abort the failure handler and a failed delivery records its own loss
instead of vanishing. The ladder never throws, so the parkOutcome disposition below runs unchanged.
*/
import { deliverRemediationDiagnostic } from "./review-remediation-diagnostic-delivery.js";
import { logOverlapWaitExhaustion } from "./overlap-wait-exhaustion-notice.js";
import { captureMergeContentDescriptor } from "../merge/merge-content-capture.js";
import {
  rerouteUnrunPreMergeGateToReview,
  stampGateReseedAnnouncedPass,
  unreportedDispatchStopLine,
} from "../merge/pre-merge-gate-reseed.js";
/*
FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
The exhaustion disposition this sink owns. The sentence and its classifier are core's, so the producer here,
`isPreMergeGateReseedBudgetExhaustedPark`, and the wedge descriptor in
`notification/task-wedge-notification.ts` cannot drift apart by a reworded clause.
*/
import { authorGateReseedExhaustionPark } from "../merge/gate-reseed-budget-park.js";
/*
FNXC:RefusalTokenSingleSource 2026-12-07-12:44: this producer's token is the shared constant, not a literal.
`unclaimed-graph-work`'s durable-record arm and `notification/task-wedge-notification.ts` both read this same
export, so the sentence that terminalizes a no-progress execute loop can never be renamed out of its own
matchers. Kept at module scope rather than beside the template: `handleGraphFailure`'s body has a measured
line-count bound (`executor-lifecycle-ownership-ledger.test.ts`) and the note belongs to the import.
*/
import { EXECUTION_DISPATCH_LOOP_EXHAUSTED_PREFIX } from "../refusal-park-tokens.js";
import { MERGE_BOUNDARY_RECOVERY_VALUE, MERGE_BOUNDARY_UNPROVEN_VALUE } from "../workflows/workflow-merge-nodes.js";
import { emitMergeBoundaryUnprovenParked } from "./emit-merge-boundary-unproven-audit.js";
import { PAUSE_ABORT_PARK_ERROR_MARKER, PAUSE_ABORT_PARK_OPERATOR_MARKER } from "../self-healing.js";
import { isReviewRemediationRoundProven } from "./optional-step-revision.js";
/*
FNXC:ReviewEntryDeliveryProof 2026-12-07-21:52 (RUFU-516, Door 3):
The pure verdict type + the shared refusal-text factory. Door 3 is the graph-failure arm for a card
standing OUTSIDE the review lane with an authored failed gate row: the ladder's review-lane producer
leg is clamped to the review column, so without this arm that shape never schedules a remediation
round — the proof refusal below is what makes the producer run instead of the fall-through claiming
a crossing that never happened.
*/
import {
  reviewEntryDeliveryRefusalText,
  type ReviewEntryDeliveryProofRefusalCode,
  type ReviewEntryDeliveryProofVerdict,
} from "../workflows/review-entry-delivery-proof.js";
import {
  formatGraphFailureDiagnostic,
  graphFailureNodeErrorText,
  graphFailureValue,
  graphRunReportedPendingReview,
  isMergeGraphFailure,
  isStalePauseAbortParkFailure,
  latestFailedPreMergeWorkflowStep,
  isSessionContentionGraphFailure,
  isWorkspacePreparationGraphFailure,
  isOverlapWaitGraphFailure,
  isWorktreeBaseRefreshGraphFailure,
} from "./graph-failure-pure.js";
/*
FNXC:ReviewRemediationCriticalGate 2026-12-18-17:35 (RUFU-902):
The canonical leaf owns the critical-finding policy so the park and any sibling surface consult one
home; the report type is type-only (erased at compile time) and adds no runtime edge here.
*/
import {
  countUnresolvedCriticalFindings,
  offersBypassAgainstUnresolvedCritical,
} from "./review-remediation-refusal-text.js";
import type { PreMergeRemediationDeclineReport } from "./request-pre-merge-optional-step-fix.js";
import type { AppendReviewRemediationOutcome } from "./append-review-remediation-steps.js";
/*
 * FNXC:WorkflowMetadataInvalid 2026-11-29-05:57 (RUFU-771): the tolerant parser for the malformed-metadata
 * failure value. Parsed here (and not merely matched by prefix) so the History sentence can name the
 * field and the refused count, which is the only actionable content this refusal has for an operator.
 */
import { parseWorkflowMetadataInvalidValue } from "./json-string-list.js";
import {
  isBenignInReviewPauseAbort,
  isTransientResumeAfterRestartGraphFailure,
} from "./graph-resume-predicates.js";
import {
  buildExecuteRequeueLoopHighWaterSignature,
  EXECUTE_REQUEUE_LOOP_VISIBLE_THRESHOLD,
  MAX_EXECUTE_REQUEUE_LOOP_CYCLES,
} from "./requeue-loop.js";
import {
  resolveCompleteColumnFor,
  resolveReboundColumnFor,
  resolveTerminalColumnsFor,
} from "./lifecycle-columns.js";
import {
  isAwaitingGraphFailureValue,
  isTerminalMergeGraphFailureValue,
  isHandedOffAndWorkComplete,
} from "./task-predicates.js";
import type { PausedAbortProvenance } from "./paused-abort-provenance.js";

const MAX_TRANSIENT_GRAPH_RESUME_RETRIES = 2;
const TRANSIENT_GRAPH_RESUME_RETRY_BACKOFF_MS = process.env.VITEST || process.env.NODE_ENV === "test" ? 0 : 1_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirror TaskExecutor method/map surface
type AnyFn = (...args: any[]) => any;

export type HandleGraphFailureDeps = {
  store: TaskStore;
  rootDir: string;
  options: { stuckTaskDetector?: { untrackTask?: (taskId: string) => void }; [k: string]: unknown };
  /*
  FNXC:WorktreeLiveness 2026-10-08-04:04 (RUFU-323):
  `activeWorktrees` is an OWNERSHIP registry (taskId -> checkout paths), not a running-work registry,
  and this handler is one of the two places allowed to end an ownership claim: a terminal park it lands
  must delete the entry. Neither release path happens otherwise — `execute()`'s `finally` releases only
  external-execution checkouts (`run-implementation.ts` finally -> `releaseExternalExecutionActiveWorktree`,
  which reads `externalExecutionHeldTaskIds` and returns for an ordinary graph run), and the release
  inside `execute()` is `if (task.paused)`, which a failed card never satisfies. That is why the four
  benign releases above are written as `deps.activeWorktrees.delete(task.id)` inline (the FN-6782
  in-file precedent states the reason outright: "The execute() finally does not delete activeWorktrees
  on this path"). Before RUFU-323 no terminal park released anything, so a failed card's entry survived
  forever and `InProcessRuntime.getMetrics()` — which counted this map's size as in-flight work —
  reported a project that was executing nothing as busy, and `ProjectManager.restartProjectRuntime()`
  refused its isolation transition with `{ kind: "active_tasks" }` until `force`.

  Release only where a park is PROVEN landed. Each release site below sits after the write's own
  landed signal (a fenced-CAS flag or `retryTerminalFailurePersistence`'s committed result), never after
  the call: a fenced updater that returns `null` declines the write, a thrown write leaves the row
  lane-resident for `resumeOrphaned()` / self-healing, and a run-identity or live-surface fence short-
  circuits before the write — in all three the card may still be live, and a newer run re-registers its
  own binding through `addActiveWorktree`. Deleting on a skipped park would remove a live run's holder
  while its checkout is still in use.

  Releasing the in-memory binding does NOT expose the card's worktree: the durable leg of
  `findActiveWorktreeOwner` (`executor/worktree-ownership.ts`) resolves the `in-review` lane and any
  task with an owned `fusion/<id>` branch as a holder independently of this map, so the checkout stays
  protected from pool reuse and cleanup either way.
  */
  activeWorktrees: Map<string, Set<string>>;
  completionFinalizedTaskIds: Set<string>;
  graphExecuteSelfRequeued: Set<string>;
  graphToolFailureRunCursors: Map<string, number>;
  pausedAborted: Set<string>;
  pausedAbortProvenance: Map<string, PausedAbortProvenance>;
  userCanceledTaskIds: Set<string>;
  /*
  FNXC:WorkflowLifecycle 2026-08-15-22:15 (restored post-wave-18): liveness surfaces consumed by the
  transient-resume scheduled retry's FIRE-TIME guard, so a retry armed before a pause/delete/move/park
  cannot re-dispatch a task that is no longer in a safe WIP resume state.
  */
  executing: Set<string>;
  resumingUnpaused: Set<string>;
  activeSessions: Map<string, unknown>;
  activeStepExecutors: Map<string, unknown>;
  activeWorkflowStepSessions: Map<string, unknown>;
  activeCliTaskSessions: Map<string, unknown>;
  activeWorkflowGraphAbortControllers: Map<string, AbortController>;
  processWideGraphRouting: Set<string>;
  /** Deferred terminal-park callbacks currently in flight (restart-recovery intent chain). */
  deferredTerminalParksInFlight: Set<string>;
  getRunContextFor: (taskId: string) => EngineRunContext | undefined;
  clearCompletedTaskWatchdog: (taskId: string) => void;
  clearPausedAborted: (taskId: string) => void;
  execute: AnyFn;
  finalizeMergeConfirmedWorkflowGraphTask: AnyFn;
  getTaskCompletionBlocker: AnyFn;
  handleStaleInReviewParsePauseAbortReplay: AnyFn;
  handleStaleInReviewPlanPauseAbortReplay: AnyFn;
  handoffTaskToReview: AnyFn;
  hasLiveTaskSessionSurface: AnyFn;
  hasTrailingConsecutiveToolFailures: AnyFn;
  holdForSessionContention: AnyFn;
  isBenignManualMergeHoldPauseAbort: AnyFn;
  isReentrantPausedAbortedInFlightNode: AnyFn;
  isRemediationGraphNode: AnyFn;
  isRequiredArtifactRecoveryProtected: AnyFn;
  isRetryableBenignMergePauseAbort: AnyFn;
  parkCompletedBlockedTask: AnyFn;
  persistTokenUsage: AnyFn;
  reenterPausedAbortedWorkflowNode: AnyFn;
  resolveResumeLanes: AnyFn;
  routeGraphFailureToExecutionResume: AnyFn;
  routeGraphMergeFailureToRetry: AnyFn;
  requestPreMergeOptionalStepFix: AnyFn;
  routeImplementationIncompleteMergeGraphFailure: AnyFn;
  routeResetParsePinMismatchToRetry: AnyFn;
  routeRetryableRemediationGraphFailureToPreMergeFix: AnyFn;
  routeUnusableWorktreeGraphFailureToRecovery: AnyFn;
  /** ProjectEngine fence used by production automatic no-verdict recovery. */
  rerouteFailedNoVerdictPreMergeReview?: (task: Task) => Promise<"rerouted" | "pending" | "changed" | "unavailable" | "not-applicable">;
  /*
  FNXC:ReviewEntryDeliveryProof 2026-12-07-21:52 (RUFU-516, Door 3):
  The delivery-proof provider for the outside-review arm. Optional: absent → the arm does not exist
  and the fall-through path is byte-identical to the pre-fix shape. Present → a card outside the
  review lane whose failed pre-merge row carries an AUTHORED verdict gets its delivery measured; a
  refusal (measured zero own commits, no accepted justification) schedules the remediation producer
  instead of letting the run fall through, and a producer decline falls to the same park discipline
  with an honest decline cause. The provider receives the live row.
  */
  reviewEntryDeliveryProof?: (task: Task) => Promise<ReviewEntryDeliveryProofVerdict>;
  safeLogEntry: AnyFn;
};

/*
FNXC:WorktreeReservationRecovery 2026-09-24-06:01:
A failed pre-merge step that never acquired its checkout has no reviewer verdict to
bypass. Surface its reservation location so operators repair infrastructure rather
than treating the failure as review feedback.
*/
/*
FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
Step 5 — a read that throws on the unrun-gate failure path used to be indistinguishable from "there is no
unrun gate". This reports it instead: an engine-log error carrying the cause, one bounded run-audit row, and
one card History line naming the stage that failed. It writes no `status`, no `column` and no pause — this is
a report, not a disposition, and the run it describes is already dead. Metadata is ids/counts/fixed enums
through the FN-9175 bounded seam, so a hostile sink cannot alter the failure it describes. Only the error's
CONSTRUCTOR NAME is recorded, never its message: a store error can carry a connection string.
*/
async function reportUnrunGateSinkFailure(
  deps: HandleGraphFailureDeps,
  taskId: string,
  error: unknown,
  stage: "workflow-ir-read" | "unrun-gate-reroute",
): Promise<void> {
  const reason = error instanceof Error ? error.constructor.name : typeof error;
  executorLog.error(`${taskId}: unrun pre-merge gate recovery could not complete (stage=${stage}, cause=${reason})`);
  await deps.store.logEntry(
    taskId,
    `[gate-reseed-read-failed] ${stage} could not be evaluated, so this pass seeded nothing and counted no attempt`
      + ` — the engine could not read the evidence this lane decides from (cause: ${reason}).`
      + ` Retry the task once the store is healthy, or bypass the named gate if its review is known to be non-blocking.`,
    undefined,
    deps.getRunContextFor(taskId),
  ).catch(() => undefined);
  await emitBoundedRunAudit(deps.store, {
    taskId,
    agentId: "graph-failure",
    runId: deps.getRunContextFor(taskId)?.runId ?? generateSyntheticRunId("graph-failure", taskId),
    domain: "database",
    // The paired `-no-action` shape of the re-route event: the pass examined a card and seeded nothing.
    mutationType: "task:merge-unrun-pre-merge-gate-rerouted-no-action",
    target: taskId,
    metadata: {
      taskId,
      reason: "read-failed",
      source: "graph-failure",
      stage,
      errorClass: reason,
    },
  });
}

/*
FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
The precondition of the "already advanced" sentence, measured at the moment the sentence is WRITTEN rather
than inherited from a snapshot taken before a long run. Returns the column only when the DURABLE row still
sits outside the implementation lane; `null` covers both "the card came back" and "the row could not be
read", which are the two states where claiming it advanced would be a false sentence. A failed read is never
confirmation — RUFU-425's rule that a read which cannot answer must not be reported as a verdict.
*/
async function readAdvanceProof(
  deps: HandleGraphFailureDeps,
  taskId: string,
  wipColumn: string | undefined,
  reviewColumn: string | undefined,
): Promise<{ column: string } | null> {
  if (wipColumn === undefined) return null;
  try {
    const row = await deps.store.getTask(taskId);
    if (!row) return null;
    if (row.column === wipColumn) return null;
    /*
    FNXC:GateReseedAbsoluteFloor 2026-12-06-01:20 (RUFU-958):
    "Advanced" means the card left the lane this sink could still act in — and the review lane is exactly
    where the unrun-gate producer was just refused. Comparing against WIP alone let a card sitting in
    `in-review` with zero gate rows read "already advanced to 'in-review' - no further action needed", which
    is the same false sentence measured fourteen times in RUFU-1258's window, one lane over. A card that
    never left review has not advanced; it is stuck.
    */
    if (reviewColumn !== undefined && row.column === reviewColumn) return null;
    return { column: row.column };
  } catch {
    return null;
  }
}

function isWorktreeAcquisitionFailure(step: { output?: string; error?: string; notes?: string }): boolean {
  const detail = [step.output, step.error, step.notes].filter((value): value is string => typeof value === "string").join("\n");
  return /\b(?:failed|could not|unable) to acquire (?:a |the )?(?:task )?worktree\b/i.test(detail)
    || /\bworktree acquisition\b/i.test(detail);
}

async function worktreeAcquisitionRemedy(deps: HandleGraphFailureDeps, task: Task): Promise<string> {
  const settings = await deps.store.getSettings();
  const pinnedPath = task.worktree ?? pinnedWorktreePathForTask(task.id, settings, deps.rootDir);
  const reservationDirectory = await resolveWorktreePathReservationDirectory({
    canonicalPath: pinnedPath,
    worktreesDir: resolveWorktreesDir(deps.rootDir, settings),
  });
  return `Worktree acquisition failed before the review produced a verdict. Inspect the checkout reservation at ${reservationDirectory}, correct the checkout issue, then retry the task.`;
}

/*
FNXC:ReviewRemediationOwner 2026-11-18-01:26 (RUFU-516):
A review-lane card that falls through every remediation route used to end with one sentence —
"remediation was not scheduled" — plus `status = None` and `error = None`. Measured on RUFU-290
(2026-10-02, main 6b46cadd64): the same card sat in `in-review` for hours with a blocking
`failed`/`REVISE` Code Review row, no badge, no park, and no named owner, while four re-seeds and one
real review session were spent on it. Two defects are closed here:

1. The sentence denied its own guard. The fall-through is reached both when NOTHING was scheduled and
   when the ordering guard DECLINED to schedule because it believed a round already existed — and the
   guard's reason for believing that was an ordinary leftover pending step. The clause now names the
   guard that actually fired, so the log can never assert the absence of what its own premise just
   asserted the presence of.
2. Silence was not an owner. Every arm below names who holds the card next and one action that can
   actually change the state. `Retry`/re-dispatch is deliberately NOT offered for a shape whose
   blocker is a stored refusal or a published round, because a re-dispatch replays the same decision.

The classification is built only from facts this seam already holds (the resolved failing row, the
guard's own boolean, the verdict-less leg's flag, whether the producer was invoked) — never from a
claim about the producer's internal exit, which its boolean return cannot support. The producer
narrates its own exits, including a dedicated "declined without explanation" line, and this
sentences that fact rather than re-deriving it.
*/
export type ReviewLaneRemediationDeclineCause =
  | "operator-paused"
  | "verdictless-rerun-declined"
  | "retained-refusal"
  | "round-proven"
  /*
  FNXC:ReviewRemediationWitnessHonesty 2026-12-18-17:35 (RUFU-902):
  The former single `producer-declined` residue, split by the producer report: the caller used to
  hold only a boolean and asserted "its own task-history line above this one names the exit" on
  faith, unable to distinguish a decline the appender explained from one that vanished. `silent`
  names the producer defect (no explanation reached the card); `narrated` points at the producer's
  own line, now read from the report instead of assumed.
  */
  | "producer-declined-silent"
  | "producer-declined-narrated"
  | "producer-not-reached";

export type ReviewLaneRemediationDecline = {
  cause: ReviewLaneRemediationDeclineCause;
  /** Replaces the old "remediation was not scheduled" clause, naming the guard that fired. */
  clause: string;
  /** Who holds the card next, in operator-facing prose. */
  owner: string;
};

/**
 * FNXC:ReviewRemediationOwner 2026-12-07-21:09 (RUFU-516):
 * The producer-leg gate, split out of the fused `hasScheduledReviewRemediationWork` sibling so the
 * four breakout arms of the Surface Enumeration are testable at the gate itself. `structuralPending`
 * is a structural `Fix:` step awaiting work (arm a); `trailingOnlyPending` is an ordinary leftover
 * `pending` occurrence under the `reopen-trailing` policy, which is NOT a remediation round on its
 * own and skips the producer only when `roundProven` proves a round was published for THIS failing
 * gate (arm b); with the round unproven the producer runs (arm c); and with no pending step at all
 * both lines are false and the producer runs exactly as before (arm d). Returns true when the
 * producer should be invoked.
 */
export function reviewRemediationProducerShouldRun(input: {
  structuralPending: boolean;
  trailingOnlyPending: boolean;
  roundProven: boolean;
}): boolean {
  return !(input.structuralPending || (input.trailingOnlyPending && input.roundProven));
}

/**
 * FNXC:ReviewEntryDeliveryProof 2026-12-07-21:52 (RUFU-516, Door 3):
 * The outside-review-lane decision, split out so the arm is testable at the gate itself. The
 * review-lane producer leg is clamped to `failureLanes.review`, so a card standing ANYWHERE ELSE
 * with a failed pre-merge row never reached a producer — the run fell past the unrun-gate re-seed
 * (which admits verdict-less or missing rows only) and the fall-through claimed a crossing that
 * never happened. This arm exists for exactly that shape, and every clause is an exemption that
 * keeps today's path byte-identical when it holds:
 *
 * - `outsideReviewLane` — the review lane has its own producer leg; this arm is only for elsewhere;
 * - `authoredVerdict` — a verdict-less row is the re-seed lane's shape, not a proved absence;
 * - `paused` — an operator holds a paused card; the park's `operator-paused` cause owns it;
 * - `roundProven` — a remediation round is already published for THIS failing gate, so scheduling
 *   again would duplicate the wave (the FN-267 concern the review-lane leg already respects);
 * - `proof` — only a MEASURED refusal (`allowed: false`) schedules; an allow, an absent proof, or
 *   a provider that could not answer leaves today's path untouched. Degrade-open is the whole
 *   safety contract: this class's failure mode is a refusal nobody can repair, so an unmeasured
 *   leg is never a schedule trigger.
 */
export function reviewFailureOutsideReviewLaneShouldScheduleFix(input: {
  outsideReviewLane: boolean;
  authoredVerdict: boolean;
  paused: boolean;
  roundProven: boolean;
  proof: ReviewEntryDeliveryProofVerdict | undefined;
}): boolean {
  if (!input.outsideReviewLane) return false;
  if (!input.authoredVerdict) return false;
  if (input.paused) return false;
  if (input.roundProven) return false;
  return Boolean(input.proof && !input.proof.allowed);
}

/**
 * FNXC:PlanReviewOutsideReviewProducer 2026-12-14-10:15 (RUFU-1448):
 * Door 3's delivery proof is a REVIEW-ROLE-entry concept: it asks "did this card deliver work
 * before a review-role crossing", and it degrades open (`ownCommitsAhead === null` -> allowed)
 * for a pre-execution card with no recorded checkout — the honest answer, but one that left a
 * plan-review `REVISE` row standing outside the review lane with NO automatic producer: the run
 * fell to the `producer-not-reached` park and manual `fn_task_retry` was the only recovery
 * (measured twice 2026-12-12: STAS-540, STAS-544). A Plan Review failure on a pre-execution
 * card is a different class — the card has not crossed into review — and its correct producer is
 * `requestPreMergeOptionalStepFix`'s plan-replan branch, which is already bounded by the
 * revision-round ledgers (RUFU-954 unbilled rounds, `plan-review-replan-cap`, the absolute cap)
 * and authors its own visible disposition at cap exhaustion. This predicate gates that arm
 * BEFORE Door 3, so the proof contract stays byte-identical for every other gate class. Every
 * clause is an exemption that keeps today's path untouched when it holds:
 *
 * - `outsideReviewLane` — the review lane has its own producer leg;
 * - `planReviewGate` — only the plan-review gate identity routes here; a failed Code Review or
 *   other pre-merge row keeps Door 3's degrade-open contract unchanged;
 * - `reviseVerdict` — a verdict-less row is the re-seed lane's shape, and a provider/transport
 *   failure is not a plan defect (the producer's own guards refuse both as well);
 * - `paused` — an operator holds a paused card;
 * - `roundProven` — a remediation round is already published for THIS failing gate, so
 *   scheduling again would duplicate the wave.
 */
export function planReviewReviseOutsideReviewLaneShouldScheduleFix(input: {
  outsideReviewLane: boolean;
  planReviewGate: boolean;
  reviseVerdict: boolean;
  paused: boolean;
  roundProven: boolean;
}): boolean {
  if (!input.outsideReviewLane) return false;
  if (!input.planReviewGate) return false;
  if (!input.reviseVerdict) return false;
  if (input.paused) return false;
  if (input.roundProven) return false;
  return true;
}

/*
FNXC:ReviewRemediationCriticalGate 2026-12-18-17:35 (RUFU-902):
The gated owner sentence NAMES the count of unresolved critical findings and the fact that the
review authored a blocking opinion; the ungated tail is the byte-identical bypass offer the four
classifier arms already carried before this card. Split out of the arms so one sentence decides the
policy for every gated arm.
*/
function bypassWithholdingClause(unresolvedCriticalFindingCount: number | undefined): string {
  /*
  FNXC:ReviewRemediationCriticalGate 2026-12-18-18:52 (RUFU-902):
  The withheld sentence must NOT carry the literal "privileged review bypass": the completion
  criterion greps the delivered sentence for that phrase, and a withholding clause that repeats
  the forbidden offer's own name defeats the grep. "The bypass is withheld" names the same lever
  without restating its full title.
  */
  return `The bypass is withheld: the review measured ${unresolvedCriticalFindingCount ?? 0} `
    + "unresolved critical finding(s) and authored a blocking opinion, so applying it would "
    + "distribute exactly what the review refused.";
}

/*
FNXC:ReviewRemediationWitnessHonesty 2026-12-18-17:35 (RUFU-902):
The critical-gate facts for one failed row, derived once at the park site through the canonical
leaf so the boolean and the named count can never disagree.
*/
function reviewLaneRemediationCriticalGate(findingRows: WorkflowReviewFinding[] | undefined): {
  unresolvedCriticalFinding: boolean;
  unresolvedCriticalFindingCount: number;
} {
  return {
    unresolvedCriticalFinding: offersBypassAgainstUnresolvedCritical(findingRows),
    unresolvedCriticalFindingCount: countUnresolvedCriticalFindings(findingRows),
  };
}

/**
 * Decide which guard produced the fall-through. Precedence is by causal depth, not by recency: a
 * pause means an operator already holds the card, so it outranks every automatic explanation and is
 * the one shape this seam must not overwrite with a terminal badge; the verdict-less leg owns the
 * card before any remediation predicate is consulted; a retained refusal is more specific than the
 * round-proven flag it also implies; and the producer decline is the residue, split by the
 * producer report into a SILENT variant (no explanation reached the card — a producer defect) and
 * a NARRATED variant (the producer's own line above this one recorded the exit, now read from the
 * report instead of asserted on faith). With no report supplied the residue defaults to the silent
 * variant: absence of evidence is not evidence of narration.
 *
 * FNXC:ReviewRemediationCriticalGate 2026-12-18-17:35 (RUFU-902): every bypass-offering owner arm
 * consults `unresolvedCriticalFinding` and withholds the bypass when the failed row carries an
 * unresolved critical finding — the bypass would distribute exactly what the review refused.
 */
export function classifyReviewLaneRemediationDecline(input: {
  paused: boolean;
  verdictlessRerunDeclined: boolean;
  remediationRoundProven: boolean;
  retainedRefusal?: string;
  producerInvoked: boolean;
  producerReport?: { scheduled: boolean; narrated: boolean; appenderOutcome?: AppendReviewRemediationOutcome };
  /*
  FNXC:ReviewRemediationCriticalGate 2026-12-18-17:42 (RUFU-902):
  Optional so a direct call without the gate fact keeps today's behavior (offer stands); the
  caller always supplies it. The gate fires only on an explicit true.
  */
  unresolvedCriticalFinding?: boolean;
  unresolvedCriticalFindingCount?: number;
}): ReviewLaneRemediationDecline {
  if (input.paused) {
    /*
    FNXC:ReviewRemediationOwner 2026-11-18-01:26 (RUFU-516):
    Both automatic guards refuse a paused card, so a pause reaches this fall-through with the gate
    still blocking. The pause IS the visible ownership state — writing `status: "failed"` over it
    would trade a truthful badge for a false one and violate the never-disturb-a-pause rule every
    review-lane sweep follows. The History line still lands, so the card is explained either way.
    */
    return {
      cause: "operator-paused",
      clause: "remediation was not scheduled because the card is paused, and every automatic remediation route refuses a paused card by design",
      owner: "Owner: the pause itself — an operator, or an engine park awaiting one, holds this card, which is why no automatic route touched it. The state-changing action is to resume the task; the pause, not a failure badge, is the visible state that says so.",
    };
  }
  if (input.verdictlessRerunDeclined) {
    return {
      cause: "verdictless-rerun-declined",
      clause: "remediation was not scheduled because this gate failed without authoring a verdict, and its bounded re-run budget has already declined a fresh gate run",
      owner: "Owner: the operator. The reviewer never produced an opinion, so there is nothing for an executor to fix; the next state-changing action is an operator decision — replay the gate once the crash cause is gone"
        + (input.unresolvedCriticalFinding === true
          ? `. ${bypassWithholdingClause(input.unresolvedCriticalFindingCount)}`
          : ", or apply the privileged review bypass when this failed gate is known to be non-blocking."),
    };
  }
  if (input.retainedRefusal) {
    return {
      cause: "retained-refusal",
      clause: `remediation was not scheduled because the producer already attempted this round and retained a recorded refusal (${input.retainedRefusal}) on the failing gate`,
      owner: `Owner: the recorded refusal \`${input.retainedRefusal}\` on this gate row. A re-dispatch replays that same refusal. The state-changing actions are to clear the condition the refusal names`
        + (input.unresolvedCriticalFinding === true
          ? `. ${bypassWithholdingClause(input.unresolvedCriticalFindingCount)}`
          : ", or apply the privileged review bypass when this failed gate is known to be non-blocking."),
    };
  }
  if (input.remediationRoundProven) {
    return {
      cause: "round-proven",
      clause: "remediation was not scheduled a second time because a remediation round for this gate is already published and pending, and the bounce that should carry it to implementation did not complete",
      owner: "Owner: the executor holds the published pending fix round. The state-changing action is to free the lane or checkout that blocked the review-to-WIP bounce (the WIP pool or the task's acquired worktree); re-running the review would only append a second round for the same findings.",
    };
  }
  if (!input.producerInvoked) {
    /*
     * A guard skipped the producer for a reason this sentence must not pretend to know. Naming the
     * absence is honest; inventing a decline cause is the defect this block exists to remove.
     */
    return {
      cause: "producer-not-reached",
      clause: "remediation was not scheduled because no automatic producer was reachable for this gate — every review-lane admission guard declined to route it",
      owner: "Owner: the operator. No automatic route claimed this gate, so the state-changing actions are to replay the failed gate, which returns the decision to the reviewer"
        + (input.unresolvedCriticalFinding === true
          ? `. ${bypassWithholdingClause(input.unresolvedCriticalFindingCount)}`
          : ", or apply the privileged review bypass when this failed gate is known to be non-blocking."),
    };
  }
  /*
  FNXC:ReviewRemediationWitnessHonesty 2026-12-18-17:35 (RUFU-902):
  The residue, split on the producer report's `narrated` flag. No report means no evidence of
  narration, so the silent variant is the honest default. The narrated variant's claim — "the
  producer's own line above this one recorded the exit" — is now read from the report the producer
  filled, not asserted on faith.
  */
  if (input.producerReport?.narrated === true) {
    return {
      cause: "producer-declined-narrated",
      clause: "remediation was not scheduled: the remediation producer was invoked for this gate and declined with its own explanation recorded on the card above this line",
      owner: "Owner: the operator, with the producer's recorded decline line above this one as the evidence. The state-changing actions are to repair what that line names — the post-review revision budget (project `maxPostReviewFixes`) for an exhausted budget, the task checkout for an unavailable one"
        + (input.unresolvedCriticalFinding === true
          ? `. ${bypassWithholdingClause(input.unresolvedCriticalFindingCount)}`
          : " — or apply the privileged review bypass when this failed gate is known to be non-blocking."),
    };
  }
  return {
    cause: "producer-declined-silent",
    clause: "remediation was not scheduled: the remediation producer was invoked for this gate and declined without any explanation landing on the card, which is a producer defect, not an operator action",
    owner: "Owner: the operator. No explanation from the producer reached the card, so nothing above this line names its exit; the state-changing actions are to repair what the failed review itself names — the post-review revision budget (project `maxPostReviewFixes`) for an exhausted budget, the task checkout for an unavailable one"
      + (input.unresolvedCriticalFinding === true
        ? `. ${bypassWithholdingClause(input.unresolvedCriticalFindingCount)}`
        : " — or apply the privileged review bypass when this failed gate is known to be non-blocking."),
  };
}

async function retryTerminalFailurePersistence(
  store: TaskStore,
  taskId: string,
  message: string,
  runContext: EngineRunContext | undefined,
  capturedColumnMovedAt: string | undefined,
  declineIfHandedOff?: (current: Task) => boolean,
  /*
  FNXC:WorktreeLiveness 2026-10-08-04:04 (RUFU-323):
  `true` from this helper means the write RESOLVED, which is not the same claim as the terminal state
  being COMMITTED: a fenced reducer that returns `null` (already terminal, deleted, paused, an
  incomparable `columnMovedAt` after an operator requeue, or a completed handoff) also resolves, and
  every one of those shapes leaves the card live or delivered. A caller that ends an ownership claim
  must therefore key on the reducer actually returning a patch, which is what `onCommitted` reports —
  the same committed-signal shape the deferred chain's `fencedParked` flag and the fenced-CAS parks use.
  */
  onCommitted?: () => void,
): Promise<boolean> {
  /*
  FNXC:MergeRetryReliability 2026-09-04-02:24:
  Bounded terminal persistence can outlive an operator requeue during a store
  outage. Every retry therefore uses the same atomic lane-move fence as deferred
  recovery, so an old graph run cannot fail the newly requeued execution.
  */
  const delays = [1000, 2000, 4000, 8000, 16000, 32000, 64000];
  for (let attempt = 0; attempt < delays.length; attempt += 1) {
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
          // FNXC:WorkflowExecutor 2026-09-15-23:31: RUFU-237 Step 5 — the
          // callback answers "may the terminal write still proceed?" (it is
          // built as `!isHandedOffAndWorkComplete(...)` at the execute-family
          // sink); false means the row became a completed handoff mid-flight.
          // Covers the handoff whose columnMovedAt stamp is NOT comparable
          // (absent or non-string on either side) — the stamp fence above is
          // skipped in exactly that shape. This is defense in depth: the sink's
          // honor guard is the primary fix (RUFU-217's row was already in
          // review when the sink read it); the old stamp fence is not broken.
          || (declineIfHandedOff !== undefined && !declineIfHandedOff(current))
        ) return null;
        onCommitted?.();
        return { error: message, status: "failed" };
      }, runContext);
      return true;
    } catch (error) {
      if (attempt === delays.length - 1) {
        executorLog.error(`${taskId}: terminal graph-failure persistence exhausted: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
  return false;
}

/*
FNXC:WorkflowExecutionOwnership 2026-09-16-00:35 (RUFU-237):
Record that the graph-failure sink honored a completed handoff instead of terminalizing it.

Sighting (RUFU-217 card, 2026-09-14): `fn_task_done` succeeded and the row moved to review at
16:28:44Z; ~90 s later the SAME dispatch's session tail resolved a `failed` disposition (the execute
seam collapses out-of-band exits to `taskDone:false`) and the generic sink rewrote the delivered row
with "Workflow graph terminated with failure at node 'steps#0:step-execute'".

The card is left exactly as found — no store write, no clearPausedAborted, no `activeWorktrees`
delete: the generic sink never released those and neither do the benign neighbours, because slot
release is owned by the caller's `finally`. Only a warn + task log + audit row are recorded; the
benign sentence never enters run-audit, and token totals are persisted by the caller.

Why a free function instead of inline: `handleGraphFailure` is the U4-peeled junction box whose body
the U8 ownership ledger range-checks (`extracts both junction-box method bodies at their real size`
in executor-lifecycle-ownership-ledger.test.ts); inlining this record pushed that body past its
ceiling, so the emit lives here and the ledger guard stays honest instead of being widened.
*/
async function recordHandoffHonored(
  deps: HandleGraphFailureDeps,
  taskId: string,
  reviewLane: string,
  failedNode: string | undefined,
): Promise<void> {
  const benignMessage = `Workflow graph ended at execute-family node '${failedNode ?? "unknown"}' after the task already completed and handed off to '${reviewLane}' — honoring the handoff, card left in place`;
  executorLog.warn(`${taskId}: ${benignMessage}`);
  await deps.store.logEntry(taskId, benignMessage, undefined, deps.getRunContextFor(taskId));
  await emitBoundedRunAudit(deps.store, {
    taskId,
    agentId: "executor",
    runId: generateSyntheticRunId("graph-failure-after-handoff-honored", taskId),
    domain: "database",
    mutationType: "task:graph-failure-after-handoff-honored",
    target: taskId,
    metadata: { taskId, nodeId: failedNode ?? "unknown", column: reviewLane, reason: "work-complete-handoff" },
  });
}

/*
FNXC:StepDependencyDiagnostics 2026-12-12-02:42 (RUFU-1019):
ONE disposition, two callers: the `missing-implementation-steps` arm and the `invalid-plan-dependency:`
arm share this helper so the move-or-hold decision is implemented once. A status-only disposition was
measured to be unclaimed: a `needs-replan` row parked in an execution lane has no planning claimant at
all (the planning claimant reads the planning lane, not the status from wherever the card sits), which
RUFU-693 proved on the zero-step arm and this card extends to the dependency-refusal arm. The move goes
through `moveTaskToReplanColumn` -- the primitive Plan Review REVISE uses -- under a reason registered
for exactly this crossing; `failed` is never written, because it has no planning claimant either.

The foreach producer of `invalid-plan-dependency:` fails expansion BEFORE any template instance is
materialized and returns an EMPTY visited list, so the calling branch must key on the failure VALUE
alone -- never on `failedNode` or the visited list -- which is what lets one branch serve both producers.

Inputs: the registered reason id, the refusal class phrase reused across every outcome's History line,
the arm-specific detail interpolated into the moved line (e.g. received bytes or the carried diagnostic),
and the arm-specific closing guidance. The helper never re-reads arm inputs (no PROMPT.md access here).
*/
type PlanRefusalReplanReason = "parse-missing-implementation-steps" | "plan-invalid-step-dependencies";

async function reboundPlanRefusalToPlanningLane(
  deps: HandleGraphFailureDeps,
  live: Task,
  input: {
    reason: PlanRefusalReplanReason;
    /** Phrase naming the refusal class, reused across every outcome's History sentence. */
    subject: string;
    /** Arm-specific detail interpolated into the moved-outcome History line. */
    movedDetail?: string;
    /** Arm-specific closing guidance for the moved-outcome History line. */
    movedGuidance: string;
    /** Executor-log warning sentence for the rebound. */
    warn: string;
  },
): Promise<void> {
  const moveOutcome = await moveTaskToReplanColumn(
    deps.store,
    { id: live.id, column: live.column },
    input.reason,
    undefined,
    { workflowMoveSource: "workflow-remediation" },
  );
  const contained = typeof moveOutcome === "object"
    && moveOutcome !== null
    && (moveOutcome as ReplanMoveContainedResult).moved === false;
  const noPlanningColumn = moveOutcome === undefined;
  /*
  FNXC:StepDependencyDiagnostics 2026-12-12-02:42 (RUFU-1019):
  `moveTaskToReplanColumn` skips the move entirely when the card already stands in the destination and
  still returns the column, so a returned column equal to the source is the honest already-in-place
  shape: the moved-half status set is written, but the History sentence must not claim a move that did
  not happen.
  */
  const alreadyInPlanningLane = typeof moveOutcome === "string" && moveOutcome === live.column;
  const runContext = deps.getRunContextFor(live.id);
  const detail = input.movedDetail ? `, ${input.movedDetail}` : "";
  if (contained || noPlanningColumn) {
    await deps.store.updateTask(live.id, {
      status: "needs-replan",
      error: null,
    }, runContext);
    await deps.store.logEntry(
      live.id,
      "AI spec revision requested",
      contained
        ? `${input.subject}. This card sits in a review lane, so lifecycle containment kept it there; it is held as needs-replan in place and no step progress was cleared.`
        : `${input.subject}. The card could not be moved into a planning lane -- this workflow declares none, or the destination was at capacity -- so it is held as needs-replan in place and no step progress was cleared.`,
      runContext,
    );
  } else if (alreadyInPlanningLane) {
    await deps.store.updateTask(live.id, {
      status: "needs-replan",
      error: null,
      recoveryRetryCount: null,
      nextRecoveryAt: null,
      graphResumeRetryCount: 0,
    }, runContext);
    await deps.store.logEntry(
      live.id,
      "AI spec revision requested",
      `${input.subject}${detail}. The plan itself needs revision; the card was already standing in its planning lane, so no move was issued and it is held as needs-replan there.`,
      runContext,
    );
  } else {
    await deps.store.updateTask(live.id, {
      status: "needs-replan",
      error: null,
      recoveryRetryCount: null,
      nextRecoveryAt: null,
      graphResumeRetryCount: 0,
    }, runContext);
    await deps.store.logEntry(
      live.id,
      "AI spec revision requested",
      `${input.subject}${detail}. ${input.movedGuidance}`,
      runContext,
    );
  }
  executorLog.warn(`${live.id}: ${input.warn}`);
}

/*
FNXC:WorkflowPlanningArtifactProof 2026-12-19-08:21 (RUFU-651):
Module-scope home of the planning-seam missing-artifact park, extracted from the
handleGraphFailure junction-box body so the body stays a router (the ledger's
helper-extraction discipline). A CONFIRMED-ABSENT required artifact (as opposed to the
read-outage class owned by the arm directly above in handleGraphFailure) used to fall
through every classifier and drain into the "already advanced"/unrun-gate block, which
logs a sentence and writes NOTHING — a card whose planning node cannot prove PROMPT.md
stayed in its lane with status null and was re-dispatched into the same refusal until
the stuck budget exhausted. The planning seam emits this typed value when it cannot
prove the specification, so this helper owns it: only when the failed node is a
planning-seam node (review-lane missing-artifact rows keep their failed-pre-merge-step
owners further down in handleGraphFailure), the card parks visibly `failed` with a
diagnostic that names the artifact and the remedy, one bounded
`task:required-artifact-missing` audit row carries the ids/keys, and no column move
happens. A failed card has no automatic claimant, so the re-dispatch loop stops here;
an operator or agent writes the specification and retries.
Returns true when the failure was parked (the caller must return); false when the
failed node is not a planning-seam node so the caller keeps classifying.
*/
async function parkPlanningSeamMissingArtifactFailure(
  deps: HandleGraphFailureDeps,
  task: Task,
  result: WorkflowGraphTaskRunResult,
  missingArtifactKeys: string[],
): Promise<boolean> {
  const failedNodeId = result.visitedNodeIds[result.visitedNodeIds.length - 1] ?? "unknown";
  const workflowIr = await resolveWorkflowIrForTask(deps.store, task.id).catch(() => undefined);
  const failedNodeConfig = workflowIr?.nodes.find((node) => node.id === failedNodeId);
  if (failedNodeConfig?.config?.seam !== "planning") return false;
  const artifactList = missingArtifactKeys.join(", ");
  const message = `Planning node '${failedNodeId}' could not prove the task specification: `
    + `required artifact ${artifactList} is missing, empty, or still the unplanned seed `
    + `(${graphFailureValue(result)}). Write the specification and retry the task.`;
  await emitBoundedRunAudit(deps.store, {
    taskId: task.id,
    agentId: "graph-failure",
    runId: generateSyntheticRunId("required-artifact-missing", task.id),
    domain: "database",
    mutationType: "task:required-artifact-missing",
    target: task.id,
    metadata: {
      taskId: task.id,
      artifactKeys: missingArtifactKeys,
      nodeId: failedNodeId,
      source: "planning-seam",
      action: "parked-failed",
    },
  });
  await deps.store.updateTaskAtomic(task.id, (current) => {
    /* Idempotent fence: a row that already carries a park, an error, a pause, or an
       operator hold keeps the disposition that row owns. */
    if (current.status != null || current.error != null || current.paused || current.userPaused === true) {
      return null;
    }
    return { status: "failed", error: message };
  });
  await deps.store.logEntry(task.id, message, undefined, deps.getRunContextFor(task.id));
  await deps.persistTokenUsage(task.id);
  return true;
}

export async function handleGraphFailure(
  deps: HandleGraphFailureDeps,
  task: Task,
  result: WorkflowGraphTaskRunResult,
): Promise<void> {

    deps.clearCompletedTaskWatchdog(task.id);
    deps.options.stuckTaskDetector?.untrackTask?.(task.id);
    try {
      const loadedLive = await deps.store.getTask(task.id);
      /*
      FNXC:WorkflowLifecycle 2026-06-23-12:01:
      Graph failure handling must never mutate a different task row than the one that entered execute(). Minimal stores can return fallback rows from getTask(); treat that as an unavailable live snapshot and leave the inner executor recovery result intact instead of handing off the wrong task.
      */
      if (!loadedLive || loadedLive.id !== task.id) {
        executorLog.warn(`${task.id}: graph failure live-state refetch returned ${loadedLive?.id ?? "null"} — preserving inner executor result`);
        await deps.persistTokenUsage(task.id);
        return;
      }
      const live = loadedLive;
      /*
      FNXC:WorkflowLifecycleColumns 2026-07-30-21:40 (fleet: executor.ts handleGraphFailure):
      ONE LANE SNAPSHOT FOR THE WHOLE METHOD, declared where `live` first exists. The three wip comparisons
      below run BEFORE the re-entry classifiers' memo was created, so a snapshot declared beside that memo
      is used-before-declared — which is how the two halves came to read different boards in the first
      place. The memo is seeded from this snapshot so the classifiers still share it.
      */
      const resumeLanesMemo: { lanes?: { hold: string; wip: string; review: string; wipDeclared: boolean } } = {};
      const failureLanes = await deps.resolveResumeLanes(live.id, resumeLanesMemo);
      /*
      FNXC:Lifecycle 2026-07-16-21:22:
      FN-8141 follow-up 1 — an honest `fn_task_done(outcome="blocked")` park (status="failed",
      error "BLOCKED: <reason>", executor ~14657) must SURVIVE the same graph-teardown machinery
      that undid the original incident's failed park. Every downstream classifier in this method
      can wash the marker out: the genuine-pause-abort todo-rehome branch (~9504) clears
      status/error on a task the abort bounced back to `todo`; the execution-resume router and the
      terminal graph-failure sink (~9982) overwrite the distinctive `BLOCKED:` error with a generic
      "Workflow graph terminated with failure" string; and the engine-internal auto-continue
      (~9540) re-runs the doomed session. Self-healing (#2257/#2260) and dependency-gated scheduling
      key off this exact `BLOCKED:` error + the recorded blockedBy dependencies, so any of those
      would re-open the laundering hole. Detect the live blocked park BEFORE every other classifier
      and honor it exactly like the non-graph post-loop honor-park (executor ~12163): clear the
      in-memory pause-abort marker so `recoverPausedAbortFailures` has nothing to chase, RELEASE the
      worktree/concurrency slot (FN-6782 leaked-`maxWorktrees`-holder precedent; the graph finally
      does not delete `activeWorktrees`), and return WITHOUT touching status/error/column/
      dependencies/steps — the park stays intact for the blocker/operator. Unblocking still works:
      the operator requeue (moveTask in-progress→todo, moves.ts ~628) and `buildManualRetryResetPatch`
      clear the `BLOCKED:` error, and the scheduler leaves the parked row untouched while blockedBy
      dependencies are unmet.
      */
      if (live.status === "failed" && live.error?.startsWith("BLOCKED:")) {
        deps.clearPausedAborted(task.id);
        deps.activeWorktrees.delete(task.id);
        const blockedParkHonored = `Workflow graph run ended after an honest blocked park (${live.error}) — honoring park, not requeueing, retrying, or clearing state`;
        executorLog.log(`${task.id}: ${blockedParkHonored}`);
        await deps.store.logEntry(task.id, blockedParkHonored, undefined, deps.getRunContextFor(task.id));
        await deps.persistTokenUsage(task.id);
        return;
      }
      /*
      FNXC:ReviewEmptyContent 2026-08-28-13:14:
      The remediation seam returns false after its fenced park, so code-review-remediation fails and
      reaches this sink. That node already crossed review to the maxConcurrent WIP lane on entry; a
      terminal row left there would consume capacity forever. Settle it once with a forward WIP to
      review move before any resume/remediation classifier, using moveTask rather than the merge-queue
      handoff. preserveStatus plus a post-move reassert protects the ending, while
      allowDirectInReviewMove identifies the transition as legitimate. A rejected settle is a
      deferral and leaves the park valid in place. Reporting graph success is not an alternative:
      no-merge workflows would close succeeded and bypass guards while moving the failed card to done.
      */
      if (live.status === "failed" && live.error?.startsWith("NO REVIEWABLE CONTENT:")) {
        const parkedError = live.error;
        let settledColumn = live.column;
        if (failureLanes.wipDeclared && live.column === failureLanes.wip && failureLanes.review !== live.column) {
          try {
            await deps.store.moveTask(task.id, failureLanes.review, {
              moveSource: "engine",
              preserveProgress: true,
              preserveWorktree: true,
              preserveStatus: true,
              allowDirectInReviewMove: true,
            });
            settledColumn = failureLanes.review;
          } catch (error) {
            if (!(error instanceof TransitionRejectionError)) throw error;
            executorLog.warn(`${task.id}: empty-review terminal park could not settle into '${failureLanes.review}' (${error.message}); preserving park in '${live.column}'`);
          }
        }
        const afterSettle = await deps.store.getTask(task.id);
        if (afterSettle.status !== "failed" || afterSettle.error !== parkedError) {
          await deps.store.updateTask(task.id, { status: "failed", error: parkedError }, deps.getRunContextFor(task.id));
        }
        deps.clearPausedAborted(task.id);
        deps.activeWorktrees.delete(task.id);
        const emptyParkHonored = `Workflow graph run ended after a no-reviewable-content park — honoring terminal state in '${settledColumn}', not retrying or resuming`;
        executorLog.log(`${task.id}: ${emptyParkHonored}`);
        await deps.store.logEntry(task.id, emptyParkHonored, undefined, deps.getRunContextFor(task.id));
        await deps.persistTokenUsage(task.id);
        return;
      }
      /*
      FNXC:WorkflowMerge 2026-08-06-14:41:
      A merge requester can deliberately reject finalization, persist the blocker in `error`, and
      rebound the task to its workflow hold column. The graph then unwinds as a merge-node failure.
      Retrying or resuming that stale graph overrides the merger's durable decision and creates an
      unbounded hold -> merge -> hold loop. Honor the fresh parked row before any retry router; an
      operator retry can clear the error and start a new graph run explicitly.

      FNXC:EmptyMergeFinalize 2026-08-28-13:14:
      FN-217 removed merge-failure-rebound's backward-move authority, so an empty-merge refusal now
      remains in review. Honor that precise merger park when it carries a hard blocking status;
      requiring only the historical hold lane would let graph teardown overwrite it with a generic
      failure. The review lane already consumes no WIP capacity, so this branch performs no move.

      */
      /*
      FNXC:WorkflowIrPin 2026-07-19-21:10 (KTD-3 drift park, PR #2342):
      A graph run that exited on the drift guard carries WORKFLOW_DRIFT_PARK_CONTEXT_KEY
      and visited no nodes. Before this branch existed the result fell through to the
      generic terminal sink as a misleading `failedNode: 'unknown'` failure — and,
      combined with the stale pin (now cleared by detectDrift itself), that made a
      permanent requeue→drift→fail loop. Park it here with an accurate drift reason
      instead: preserve worktree/branch/step progress untouched, do NOT re-emit the
      `task:reconcile-workflow-drift` audit (detectDrift already emitted the ids-only
      event once), and leave the row recoverable by ordinary requeue — which now
      succeeds because the cleared pin lets the next run re-resolve the CURRENT IR
      and adopt the changed workflow.
      */
      /*
      FNXC:WorktreeLiveness 2026-11-12-03:36 (RUFU-609): this drift park deliberately does NOT release
      `deps.activeWorktrees`, and that is a decision, not an omission. RUFU-323 released the binding at
      every park whose committed write ENDS the run's ownership claim; two facts put this park outside
      that class. (1) Its terminal write is guarded by `live.status == null && live.error == null` — a
      predicate computed from a PRE-READ row, not a landed signal — so it cannot produce the committed
      verdict the release rule requires without redesigning the arm. (2) The arm performs no requeue and
      clears the stale IR pin precisely so an ordinary operator Retry resumes the card IN THIS SAME
      CHECKOUT, so the ownership claim has not ended; releasing would advertise the checkout as free to
      `listWorktreeHolders()` while the card's own recovery still lives in it. Pinned by
      `executor-terminal-failure-worktree-release.test.ts` ("keeps the binding for a park that stays
      recoverable by requeue"). Any future drift release must be PAIRED with the requeue decision that
      hands the checkout over — that pairing is what the operator's caveat requires and it is separate
      design work, not a release line added here.
      */
      if (result.context?.[WORKFLOW_DRIFT_PARK_CONTEXT_KEY] === true) {
        /*
        FNXC:WorkflowDriftPark 2026-11-29-18:19 (RUFU-1252):
        The park's sentence ASSERTS "Stale IR pin cleared", and until now that claim was false at the
        moment it was written: `detectDrift()` did clear the pin, but `validateNodeEntry`'s
        `pinNodeEntry()` re-wrote it the moment any later node with a column was entered in the SAME run
        (the merger's `merge` node on RUFU-1093). Both recovery consumers key on `workflowIrPin`, so the
        card became permanently undischargeable while its History line promised the opposite. The fix is
        honesty at the write, not a rewording: the sentence is imported from the core contract module
        (one spelling for producer and matcher) and the three pin fields are nulled in the SAME
        `updateTask` that writes `error`/`status`, so the row the sentence describes exists the instant
        the sentence reaches the card.

        The fence that protects another lane's disposition is NOT widened: a live row that already
        carries some other lane's `status`/`error` still gets no status write from this arm. But when
        that surviving error IS this same drift class and a pin field is still on the row, the pin clear
        lands alone - a re-park repeating the sentence while leaving the pin in place is exactly the
        undischargeable shape, and clearing the pin contradicts no other lane's verdict.
        */
        const runContext = deps.getRunContextFor(task.id);
        executorLog.warn(`${task.id}: ${WORKFLOW_DRIFT_PARK_MESSAGE}`);
        await deps.store.logEntry(task.id, WORKFLOW_DRIFT_PARK_MESSAGE, undefined, runContext);
        const stalePinClear = { workflowIrPin: null, workflowIrPinNodeId: null, workflowIrPinColumnId: null } as const;
        // Truthiness, not `!= null`: an empty-string column is the same fact as no column at all
        // (`serialization.ts` reads it back as undefined), so it must not trigger a write of its own.
        const rowStillCarriesPin = Boolean(live.workflowIrPin || live.workflowIrPinNodeId || live.workflowIrPinColumnId);
        if (live.status == null && live.error == null) {
          await deps.store.updateTask(task.id, {
            error: WORKFLOW_DRIFT_PARK_MESSAGE,
            status: "failed",
            ...stalePinClear,
          }, runContext);
        } else if (rowStillCarriesPin && isWorkflowDriftParkError(live.error)) {
          await deps.store.updateTask(task.id, { ...stalePinClear }, runContext);
        }
        await deps.persistTokenUsage(task.id);
        return;
      }
      /*
      FNXC:SessionContention 2026-07-25-21:30:
      Classified BEFORE every other graph-failure router. A node that could not start because another
      task holds its session path or sub-repo lease is not a provider outage, not a plan defect, and not
      a terminal failure — it is a wait. Route it to the self-recovering backoff hold, which never parks
      the task and never consumes the provider/artifact retry budgets.
      */
      /*
       * FNXC:BranchNaming 2026-08-21-09:09:
       * A rejected branch provenance is deterministic task mutation input, not a model/provider
       * outage. Park it exactly once before every retry classifier so recovery cannot replay a
       * freshly-created checkout or consume graph/provider retry budgets.
       */
      if (graphFailureValue(result) === BRANCH_WRITE_PROVENANCE_FAILURE_VALUE) {
        const branchWriteNodeError = graphFailureNodeErrorText(result);
        const diagnostic = branchWriteNodeError?.includes("branchWriteOrigin is required when branch is provided")
          ? branchWriteNodeError
          : "branchWriteOrigin is required when branch is provided";
        await deps.store.logEntry(task.id, diagnostic, undefined, deps.getRunContextFor(task.id));
        await deps.store.updateTask(task.id, { status: "failed", error: diagnostic }, deps.getRunContextFor(task.id));
        /*
        FNXC:WorktreeLiveness 2026-11-12-03:36 (RUFU-609): the provenance refusal is a run-ending park —
        the deterministic mutation input is rejected, no retry classifier reruns it, and the arm returns.
        The awaited `updateTask` above is its own landed signal (an unconditional write with no fence and
        no catch: a throw propagates out of this arm and skips the release, leaving the binding to
        `resumeOrphaned()` / self-healing), so this satisfies RUFU-323's committed-only rule
        ("Release only where a park is PROVEN landed... never after the call") without a reducer flag.
        Only the in-memory ownership claim ends here: `task.worktree`/`branch` stay on the row, and the
        durable leg of `findActiveWorktreeOwner` keeps protecting the checkout until a Retry re-acquires
        it and re-registers through `addActiveWorktree`.
        */
        deps.activeWorktrees.delete(task.id);
        await deps.persistTokenUsage(task.id);
        return;
      }
      if (isSessionContentionGraphFailure(result)) {
        await deps.holdForSessionContention(task, live, result);
        await deps.persistTokenUsage(task.id);
        return;
      }
      /*
      FNXC:WorkspacePreparation 2026-08-21-19:39:
      A workspace `git worktree add` or base-ref failure occurs before a model session exists.
      Route it through the bounded environment hold before the Plan Review provider classifier so
      Git diagnostics remain actionable and provider retry accounting is untouched.
      */
      if (isWorkspacePreparationGraphFailure(result)) {
        const diagnostic = graphFailureNodeErrorText(result)
          ?? "Workspace repository preparation failed before a reviewer session started";
        /*
        FNXC:WorkspacePreparation 2026-08-21-19:52:
        Git preparation is an environment episode, not a graph/provider retry. Reuse the durable
        worktree recovery family so Retry resets only its dedicated counter and the Git cause survives.
        */
        if (await deps.routeUnusableWorktreeGraphFailureToRecovery(task, live, result, resumeLanesMemo)) {
          /*
          FNXC:WorktreeLiveness 2026-11-12-03:36 (RUFU-609): the router-true path is a bounded
          ENVIRONMENT HOLD — the card re-queues into recovery and the same checkout is its next run's
          resume point, so the ownership claim is NOT over and no release happens here.
          */
          await deps.persistTokenUsage(task.id);
          return;
        }
        await deps.store.updateTask(task.id, {
          status: "failed",
          error: `${diagnostic} — repair/create the repository base ref or configuration, then choose Retry`,
        }, deps.getRunContextFor(task.id));
        /*
        FNXC:WorktreeLiveness 2026-11-12-03:36 (RUFU-609): reaching this write means recovery was NOT
        available, so the workspace-preparation failure is the terminal park: recovery is an operator
        repairing a base ref or configuration, not an automatic re-run. The awaited unconditional write
        (no fence, no catch — a throw propagates and skips the release) is its landed signal, so the
        run's ownership claim ends here exactly like RUFU-323's released parks; `task.worktree` /
        `task.workspaceWorktrees` keep the row-level claim for the durable ownership leg.
        */
        deps.activeWorktrees.delete(task.id);
        await deps.persistTokenUsage(task.id);
        return;
      }
      /*
      FNXC:WorktreeBaseRefresh 2026-08-01-16:33:
      Code-node acquisition publishes every stale/unknown checkout refusal as a typed graph value.
      Keep it in the same bounded delayed-resume lane as other recoverable pre-session failures so
      no handler runs, no failure edge mislabels it as a plan defect, and its exact reason survives
      in the task log. Exhaustion deliberately leaves the task held for a later clean acquisition.
      */
      if (isWorktreeBaseRefreshGraphFailure(result)) {
        const refreshKind = graphFailureValue(result)!;
        const priorRetries = live.graphResumeRetryCount ?? 0;
        if (priorRetries < MAX_TRANSIENT_GRAPH_RESUME_RETRIES) {
          const nextRetries = priorRetries + 1;
          const message = `Worktree base refresh blocked execution (${refreshKind}) — retrying in place (${nextRetries}/${MAX_TRANSIENT_GRAPH_RESUME_RETRIES})`;
          await deps.store.logEntry(task.id, message, undefined, deps.getRunContextFor(task.id));
          await deps.store.updateTask(task.id, { graphResumeRetryCount: nextRetries }, deps.getRunContextFor(task.id));
          const scheduleRetry = () => {
            /*
            FNXC:WorktreeBaseRefresh 2026-09-19-20:13:
            A delayed preparation retry must not resurrect the stale task snapshot after a pause,
            cancellation, deletion, or replacement session. Re-read human control and liveness
            when the timer fires, not only when the previous acquisition failed.
            */
            void (async () => {
              const [resume, settings] = await Promise.all([deps.store.getTask(task.id), deps.store.getSettings()]);
              if (!resume || resume.deletedAt || resume.paused || resume.userPaused
                || resume.status === "failed" || resume.column !== live.column
                || settings.globalPause || settings.enginePaused
                || deps.hasLiveTaskSessionSurface(task.id)
                || deps.executing.has(task.id) || deps.resumingUnpaused.has(task.id)
                || deps.processWideGraphRouting.has(task.id)) return;
              await deps.execute(resume);
            })().catch((err: unknown) => executorLog.error(`Failed worktree base refresh retry for ${task.id}:`, err));
          };
          const handle = setTimeout(scheduleRetry, TRANSIENT_GRAPH_RESUME_RETRY_BACKOFF_MS);
          handle.unref?.();
        } else {
          await deps.store.logEntry(
            task.id,
            `Worktree base refresh remains blocked (${refreshKind}) — retry budget exhausted; task remains held`,
            undefined,
            deps.getRunContextFor(task.id),
          );
        }
        await deps.persistTokenUsage(task.id);
        return;
      }
      if (isOverlapWaitGraphFailure(result)) {
        /*
        FNXC:OverlapAcquisitionPark 2026-11-14-15:50 (RUFU-1040):
        A file-scope overlap wait that reached the graph as a typed hold. This arm exists to keep the refusal
        away from the two sinks below it: the terminal park (which writes `status:"failed"` plus the sentence,
        and that write is what made a waiting card read as finished and re-admitted it) and
        `routeGraphFailureToExecutionResume`, the ONLY router that spends an `executionRearmEpisode` unit.
        Measured cost of not having it: RUFU-593 burned 5 re-arm units in 4 m 10 s (13:02:34 → 13:06:44) and
        was parked by the ceiling at 14:51, rebuilding its worktree every cycle while its predecessor gained
        nothing.

        `graphResumeRetryCount` is reused, not a new counter: base-refresh and the bootstrap arms already
        share it and it is cleared on clean completion. Exhaustion deliberately writes NOTHING — the wake path
        is event-driven (`releaseFileScopeWaitingContinuations` on the holder's committed release, plus
        `reconcileReleasedOverlapWaits`), and this timer is a backstop. A waiting card ends this pass exactly
        as it started: held, honest, and charged nothing.
        */
        const current = await deps.store.getTask(task.id);
        if (!current || deps.hasLiveTaskSessionSurface(task.id) || deps.executing.has(task.id)) {
          await deps.persistTokenUsage(task.id);
          return;
        }
        const overlapRetries = current.graphResumeRetryCount ?? 0;
        if (overlapRetries < MAX_TRANSIENT_GRAPH_RESUME_RETRIES) {
          const nextRetries = overlapRetries + 1;
          await deps.store.logEntry(
            task.id,
            `Waiting on a file-scope predecessor — retrying in place (${nextRetries} of ${MAX_TRANSIENT_GRAPH_RESUME_RETRIES}), no execution re-arm unit spent`,
            undefined,
            deps.getRunContextFor(task.id),
          );
          await deps.store.updateTask(task.id, { graphResumeRetryCount: nextRetries }, deps.getRunContextFor(task.id));
          const handle = setTimeout(() => {
            void (async () => {
              /* Same re-read rule as the base-refresh arm: a pause, deletion, replacement session or a
                 column change during the backoff must not be resumed over. */
              const resume = await deps.store.getTask(task.id);
              if (!resume || resume.deletedAt || resume.paused || resume.userPaused
                || resume.status === "failed" || resume.column !== live.column
                || deps.hasLiveTaskSessionSurface(task.id)
                || deps.executing.has(task.id) || deps.resumingUnpaused.has(task.id)
                || deps.processWideGraphRouting.has(task.id)) return;
              await deps.execute(resume);
            })().catch((err: unknown) => executorLog.error(`Failed overlap-wait graph resume for ${task.id}:`, err));
          }, TRANSIENT_GRAPH_RESUME_RETRY_BACKOFF_MS);
          handle.unref?.();
        } else {
          /*
          FNXC:OverlapWaitAttribution 2026-12-02-09:35 (RUFU-1133):
          Exhaustion used to publish ONE fixed sentence, so a card whose wait was already SPENT kept claiming it
          was OWED - the census behind this arm is 107 such cards. The three dispositions (spent / conjunct-unmet
          / nothing-provable), the sentences, and why both writes ride `logDiagnosticOnce` live in
          `overlap-wait-exhaustion-notice.ts`. What stays here is the arm's own contract, and it is the reason the
          helper may write nothing but a notice: exhaustion deliberately writes NOTHING else - no status, no
          error, no counter, and no release from the dispatch path. The wake path is event-driven
          (`releaseFileScopeWaitingContinuations` on the holder's committed release, plus
          `reconcileReleasedOverlapWaits`), and a release authored from inside a failed graph run would be a
          second release authority.
          */
          await logOverlapWaitExhaustion(
            { store: deps.store, logWarn: (message) => executorLog.warn(message) },
            task.id,
            current.overlapBlockedBy ?? null,
            deps.getRunContextFor(task.id),
          );
        }
        await deps.persistTokenUsage(task.id);
        return;
      }
      /*
      FNXC:MissingWorktreeRecovery 2026-07-16-18:25:
      An unusable-worktree session-start refusal inside a graph node must route to the bounded
      worktree-session recovery BEFORE any other classifier: FN-7977's provider-failure hold
      would otherwise retry the same stale worktree in place, and the terminal sink would park
      the task failed with the signature erased (FN-7996 looped dispatch→park all day).
      */
      if (await deps.routeUnusableWorktreeGraphFailureToRecovery(task, live, result, resumeLanesMemo)) {
        await deps.persistTokenUsage(task.id);
        return;
      }
      if (isRequiredArtifactReadFailedValue(graphFailureValue(result))) {
        /*
        FNXC:WorkflowArtifacts 2026-07-21-17:00:
        A TaskStore read outage is not proof that an artifact is absent. Keep the
        task in place and use the bounded graph-resume budget instead of replanning
        or terminalizing a possibly healthy workflow contract.
        */
        const priorRetries = live.graphResumeRetryCount ?? 0;
        if (priorRetries < MAX_TRANSIENT_GRAPH_RESUME_RETRIES) {
          const nextRetries = priorRetries + 1;
          const message = `Required workflow artifact could not be read — retrying in place (${nextRetries}/${MAX_TRANSIENT_GRAPH_RESUME_RETRIES})`;
          await deps.store.logEntry(task.id, message, undefined, deps.getRunContextFor(task.id));
          await deps.store.updateTask(task.id, { graphResumeRetryCount: nextRetries }, deps.getRunContextFor(task.id));
          const scheduleRetry = () => {
            void (async () => {
              try {
                const resumeTask = await deps.store.getTask(task.id);
                if (await deps.isRequiredArtifactRecoveryProtected(resumeTask) || resumeTask.status === "failed") return;
                await deps.execute(resumeTask);
              } catch (err) {
                executorLog.error(`Failed required-artifact read retry for ${task.id}:`, err);
              }
            })();
          };
          const handle = setTimeout(scheduleRetry, TRANSIENT_GRAPH_RESUME_RETRY_BACKOFF_MS);
          handle.unref?.();
        } else {
          await deps.store.logEntry(
            task.id,
            "Required workflow artifact read retry budget exhausted — task remains held in its current state",
            undefined,
            deps.getRunContextFor(task.id),
          );
        }
        await deps.persistTokenUsage(task.id);
        return;
      }
      const missingArtifactKeys = parseRequiredArtifactMissingValue(graphFailureValue(result));
      if (missingArtifactKeys
        && await parkPlanningSeamMissingArtifactFailure(deps, task, result, missingArtifactKeys)) {
        return;
      }
      if (graphFailureValue(result) === DEPENDENCY_BOOTSTRAP_CONFIGURATION_REQUIRED_VALUE) {
        /*
         * FNXC:DependencyBootstrap 2026-10-01-03:05:
         * FN-9438 requires a declared runtime or dependency-group mismatch to remain an operator
         * configuration hold. Scheduling it like a provider outage only retries an impossible command.
         */
        const message = "Dependency bootstrap requires project configuration — task remains held until worktreeInitCommand or project runtime configuration is updated";
        executorLog.warn(`${task.id}: ${message}`);
        await deps.store.logEntry(task.id, message, undefined, deps.getRunContextFor(task.id));
        await deps.persistTokenUsage(task.id);
        return;
      }
      const metadataInvalidSignal = parseWorkflowMetadataInvalidValue(graphFailureValue(result));
      if (metadataInvalidSignal) {
        /*
         * FNXC:WorkflowMetadataInvalid 2026-11-29-05:55 (RUFU-771):
         * Persisted workflow metadata that carries a non-string element is an operator data-repair hold,
         * modelled on the dependency-configuration arm above and deliberately NOT on the
         * provider-failure arm below it. Malformed board data does not heal by retrying: burning
         * `graphResumeRetryCount` and re-dispatching the same row would re-arrive at the identical
         * refusal twice and then park the card with a message about a provider outage it never had.
         * Routing it into plan-replan would be worse — a replan regenerates PROMPT.md, which is not the
         * damaged artifact, so the card would re-refuse with its own name and field on every cycle until
         * the planning-reseed ceiling stopped it. The repair owner is therefore named in the sentence:
         * the workflow definition or this task's persisted step metadata, never the task prompt.
         *
         * The field and the refused count are both written to History because they are the whole
         * actionable content of this refusal — which saved field, and how many entries in it are unusable.
         */
        const refusedCount = metadataInvalidSignal.rejectedCount;
        const message = `Workflow metadata is malformed — field ${metadataInvalidSignal.field} carries `
          + (refusedCount === null ? "one or more unusable" : `${refusedCount} unusable`)
          + " element(s). Task remains held for operator repair of the workflow definition or this task's "
          + "persisted step metadata; no replan and no retry budget is spent on this refusal";
        executorLog.warn(`${task.id}: ${message}`);
        await deps.store.logEntry(task.id, message, undefined, deps.getRunContextFor(task.id));
        await deps.persistTokenUsage(task.id);
        return;
      }
      if (graphFailureValue(result) === PLAN_REVIEW_PROVIDER_FAILURE_HOLD_VALUE) {
        /*
         * FNXC:PlanReviewReplan 2026-07-15-16:35:
         * FN-7977: graph-native Plan Review provider failures are a bounded
         * in-place retry. They must not follow the built-in failure edge into
         * plan-replan or overwrite a progressed card's column, worktree, or steps.
         */
        const priorRetries = live.graphResumeRetryCount ?? 0;
        if (priorRetries < MAX_TRANSIENT_GRAPH_RESUME_RETRIES) {
          const nextRetries = priorRetries + 1;
          const message = `Plan Review provider failure — retrying in place (${nextRetries}/${MAX_TRANSIENT_GRAPH_RESUME_RETRIES})`;
          executorLog.warn(`${task.id}: ${message}`);
          await deps.store.logEntry(task.id, message, undefined, deps.getRunContextFor(task.id));
          await deps.store.updateTask(task.id, {
            graphResumeRetryCount: nextRetries,
          }, deps.getRunContextFor(task.id));
          const scheduleRetry = () => {
            deps.execute(live).catch((err: unknown) =>
              executorLog.error(`Failed Plan Review provider retry for ${task.id}:`, err),
            );
          };
          const handle = setTimeout(scheduleRetry, TRANSIENT_GRAPH_RESUME_RETRY_BACKOFF_MS);
          handle.unref?.();
        } else {
          const message = "Plan Review provider retry budget exhausted — task remains held in its current state";
          executorLog.warn(`${task.id}: ${message}`);
          await deps.store.logEntry(task.id, message, undefined, deps.getRunContextFor(task.id));
        }
        await deps.persistTokenUsage(task.id);
        return;
      }
      if (live.mergeDetails?.mergeConfirmed === true && live.column !== await resolveCompleteColumnFor(deps.store, live.id)) {
        if (await deps.finalizeMergeConfirmedWorkflowGraphTask(live.id, "graph-failure")) {
          await deps.persistTokenUsage(task.id);
          return;
        }
      }
      // A paused/aborted implementation is not a graph failure while the task
      // is still in-progress — leave the pause machinery in charge instead of
      // parking the task in review.
      const pausedAborted = deps.pausedAborted.has(task.id);
      const abortProvenance = deps.pausedAbortProvenance.get(task.id);
      const mergeSeamAborted = abortProvenance === "merge-seam";
      const completionFinalizeAborted = abortProvenance === "completion-finalize";
      const persistedCompletionFinalizeLog = live.log?.some((entry) => entry.action.includes("Execution paused after completion — finalizing to in-review")) === true;
      const persistedCompletedProgress = live.steps.length > 0 && live.steps.every((step) => step.status === "done" || step.status === "skipped");
      /*
      FNXC:WorkflowLifecycle 2026-06-17-23:39: A real live pause still parks even if stale provenance says completion-finalize; completed handoff rows are expected to be unpaused.

      FNXC:WorkflowLifecycle 2026-06-18-10:57:
      FN-6644: a completed/no-commit execution that already finalized to in-review must not be re-parked as an operator-action pause abort when later teardown overwrites FN-6625 `completion-finalize` provenance with `hard-cancel` (FN-6641). Only suppress the pause-abort branch for already-finalized, non-in-progress rows with no live user/global pause; active execution hard-cancel and genuine pause/global-pause still park or preserve exactly as before.

      FNXC:WorkflowLifecycle 2026-06-18-12:00:
      FN-6647 closes the remaining durability gap by deriving already-finalized completion from the persisted task row: non-in-progress column, completed steps, no live pause/status/error, and the finalize-to-review log entry. The volatile `completionFinalizedTaskIds` marker still helps within one executor lifecycle, but teardown/restart loss must not reclassify a completed in-review row as a hard-cancel pause abort.
      */
      /* FNXC:WorkflowLifecycleColumns 2026-07-30-21:40 (fleet): on a renamed board a completed,
         already-finalized row read as still-in-wip, so FN-6644/FN-6647's suppression never fired and the
         row was re-parked as an operator-action pause abort — the durability gap those tickets closed. */
      const alreadyFinalizedToReview = Boolean(
        live.column !== failureLanes.wip
          && persistedCompletedProgress
          && live.status == null
          && live.error == null
          && live.userPaused !== true
          // FNXC:WorkflowLifecycle 2026-06-18-16:20:
          // FN-6648: do NOT require `paused !== true` here. The
          // paused-after-completion graceful-exit path (executor ~8748/8194)
          // finalizes a FULLY COMPLETED task to in-review while leaving a
          // NON-user `paused: true` flag set — handoffToReview /
          // applyInReviewEnterEffects clear status/blockedBy/overlapBlockedBy
          // but never `paused`. Requiring `paused !== true` made this clean
          // completion unrecognizable, so `genuinePauseAbort` parked it failed
          // with the spurious "engine abort during pause/resume" error
          // (FN-6638 recurrence). `userPaused`/global-pause are still excluded,
          // and `persistedCompletedProgress` + `persistedCompletionFinalizeLog`
          // + status/error == null keep this scoped to genuine completions.
          && abortProvenance !== "global-pause"
          && !mergeSeamAborted
          && persistedCompletionFinalizeLog,
      );
      const completionFinalized = completionFinalizeAborted || deps.completionFinalizedTaskIds.has(task.id) || alreadyFinalizedToReview;
      const suppressFinalizedCompletionAbort = Boolean(
        completionFinalized
          && live.column !== failureLanes.wip
          && !live.userPaused
          // FN-6648: `paused !== true` intentionally dropped here too — the
          // suppression is already gated on `completionFinalized` (completed
          // steps + finalize-to-review evidence) plus userPaused/global-pause
          // exclusions, so a lingering non-user post-completion pause flag must
          // not defeat it. See alreadyFinalizedToReview note above.
          && abortProvenance !== "global-pause"
          && !mergeSeamAborted,
      );
      const genuinePauseAbort = Boolean(
        live.userPaused
          || abortProvenance === "global-pause"
          // FN-6648: gate the bare `paused` clause on the completion-finalize
          // suppression so a completed task carrying a non-user post-completion
          // pause flag is not parked as an operator-action failure.
          || (live.paused && !mergeSeamAborted && !suppressFinalizedCompletionAbort)
          || (pausedAborted && !mergeSeamAborted && !completionFinalizeAborted && !suppressFinalizedCompletionAbort),
      );
      const failedNodeForLog = result.visitedNodeIds[result.visitedNodeIds.length - 1] ?? "unknown";
      const failureValueForLog = graphFailureValue(result) ?? "none";
      if (pausedAborted || live.paused || live.userPaused || abortProvenance) {
        deps.safeLogEntry(
          task.id,
          `Pause abort classified: provenance=${abortProvenance ?? "unknown"}; node=${failedNodeForLog}; interrupted=${result.interruptedNodeId ?? "none"}; abortKind=${result.interruptedAbortKind ?? "none"}; column=${live.column}; status=${live.status ?? "none"}; paused=${live.paused === true}; userPaused=${live.userPaused === true}; value=${failureValueForLog}; genuine=${genuinePauseAbort}; mergeSeam=${mergeSeamAborted}; completionSuppressed=${suppressFinalizedCompletionAbort}`,
        );
      }
      /*
      FNXC:WorkflowLifecycle 2026-08-29-02:20:
      FN-249 treats an operator cancellation as the terminal outcome for its in-flight graph run.
      Keep the existing breadcrumb, then stop before every recovery classifier so a canceled run
      cannot retry a merge or manufacture a failed park; engine aborts have no user-cancel marker
      and retain their existing recoveries.

      FNXC:WorkflowLifecycle 2026-08-31-06:41:
      "its in-flight graph run" is enforced at the RUN BOUNDARY, not here. Every abort marker this
      function reads (`userCanceledTaskIds`, `pausedAborted`, `pausedAbortProvenance`) is a plain
      task-keyed in-memory collection with no run identity, and `executeWorkflowGraph` now clears
      them as each run is born -- see the reset there. That is what makes this check honest: a marker
      present at teardown can only have been set DURING this run.

      An earlier attempt guarded HERE instead, by asking whether the run "carried abort evidence",
      and it failed in exactly the way it was meant to prevent. It counted `pausedAborted` as
      evidence, but `awaitAbortInFlightTaskWork` stamps that marker UNCONDITIONALLY -- even when the
      cancel finds no live surface -- so a dashboard Retry on an idle card left it set and the NEXT
      run read it as its own. Worse, the same stale marker also turns `genuinePauseAbort` true below,
      so a REVISE was classified as a pause abort even once it got past this branch. Both traps have
      one cause, and it is the missing per-run reset, not the reading of it.
      */
      if (deps.userCanceledTaskIds.has(task.id)) {
        deps.clearPausedAborted(task.id);
        deps.activeWorktrees.delete(task.id);
        const cancellationExit = "Workflow graph run ended after operator cancellation — no merge routing, no failure park";
        executorLog.log(`${task.id}: ${cancellationExit}`);
        await deps.store.logEntry(task.id, cancellationExit, undefined, deps.getRunContextFor(task.id));
        await deps.persistTokenUsage(task.id);
        return;
      }
      /*
      FNXC:WorkflowLifecycleColumns 2026-07-30-21:40 (PR #2640 review, greptile P2): one lane
      snapshot for one recovery decision — see `resolveResumeLanes`. Eligibility and re-entry are two
      halves of the SAME decision and must not read different boards.

      FNXC:WorkflowLifecycleColumns 2026-07-30-21:40 (fleet): the surrounding branches share it now too.
      This method asked "still in the wip lane?" in three more places as the default lineage's id while
      creating this memo for the classifiers — so the classifiers read the board and the branches around
      them read the default names.
      */
      /*
      FNXC:ManualMergeHoldPauseAbort 2026-09-13-11:01:
      Evaluate the narrow auto-merge-off manual-hold recovery before honoring a merger park. A
      matching stale pause-abort failure may clear only in place; every other parked merge error,
      including an auto-merge-on stale row, remains merger-owned and cannot reach retry routing.
      A user-paused stale row instead continues to the user-pause guard below, which must retain
      operator control rather than treating a former engine park as a merger decision.
      */
      if (genuinePauseAbort && await deps.isBenignManualMergeHoldPauseAbort(live, result, abortProvenance, pausedAborted, resumeLanesMemo)) {
        deps.clearPausedAborted(task.id);
        deps.activeWorktrees.delete(task.id);
        const manualHoldBenign = "Workflow graph run ended at manual merge hold with auto-merge off — benign, in-review manual-hold state preserved for Merge & Close";
        executorLog.log(`${task.id}: ${manualHoldBenign}`);
        await deps.store.logEntry(task.id, manualHoldBenign, undefined, deps.getRunContextFor(task.id));
        if (live.status != null || live.error != null) {
          await deps.store.logEntry(task.id, "Auto-recovered: cleared stale auto-merge-off manual merge hold pause-abort failure — failure notification suppressed", undefined, deps.getRunContextFor(task.id));
          await deps.store.updateTask(task.id, { status: null, error: null }, deps.getRunContextFor(task.id));
        }
        await deps.persistTokenUsage(task.id);
        return;
      }
      const parkedMergeNode = result.visitedNodeIds[result.visitedNodeIds.length - 1];
      if (
        live.error != null &&
        (!isStalePauseAbortParkFailure(live, parkedMergeNode) || live.userPaused !== true) &&
        (live.column === failureLanes.hold
          || (live.column === failureLanes.review && live.status === "failed")) &&
        isMergeGraphFailure(parkedMergeNode)
      ) {
        deps.clearPausedAborted(task.id);
        deps.activeWorktrees.delete(task.id);
        const mergerParkHonored = `Workflow graph run ended after merger parked task with blocker (${live.error}) — honoring park, not retrying or resuming merge`;
        executorLog.log(`${task.id}: ${mergerParkHonored}`);
        await deps.store.logEntry(task.id, mergerParkHonored, undefined, deps.getRunContextFor(task.id));
        await deps.persistTokenUsage(task.id);
        return;
      }
      if (genuinePauseAbort && await deps.isReentrantPausedAbortedInFlightNode(live, result, abortProvenance, pausedAborted, deps.userCanceledTaskIds.has(task.id), resumeLanesMemo)) {
        if (await deps.reenterPausedAbortedWorkflowNode(live, result, abortProvenance, resumeLanesMemo)) {
          return;
        }
      }
      /*
      FNXC:WorkflowMerge 2026-07-14-18:20:
      FN-1165 greptile P1: system pause (`live.paused` without userPaused/global-pause) must still enter the
      implementation-incomplete merge classifier. Requiring `live.paused !== true` let pause-abort parking win and
      skipped fail-closed/resumable routing for missing implementation proof. User pause and global-pause stay excluded.
      */
      if (
        genuinePauseAbort
        && abortProvenance !== "global-pause"
        && abortProvenance !== "completion-finalize"
        && live.userPaused !== true
        && isMergeGraphFailure(failedNodeForLog)
        && failureValueForLog === "implementation-incomplete"
      ) {
        if (await deps.routeImplementationIncompleteMergeGraphFailure(live, failedNodeForLog)) {
          return;
        }
      }
      if (genuinePauseAbort && await deps.isRetryableBenignMergePauseAbort(live, result, abortProvenance, pausedAborted, deps.userCanceledTaskIds.has(task.id), resumeLanesMemo)) {
        if (await deps.routeGraphMergeFailureToRetry(live, result, abortProvenance)) {
          return;
        }
      }
      if (genuinePauseAbort && isBenignInReviewPauseAbort(live, result, abortProvenance, pausedAborted, deps.userCanceledTaskIds.has(task.id), failureLanes.review)) {
        deps.clearPausedAborted(task.id);
        deps.activeWorktrees.delete(task.id);
        const inReviewBenign = "Workflow graph run ended during engine pause/resume while already in-review — benign, in-review state preserved";
        executorLog.log(`${task.id}: ${inReviewBenign}`);
        await deps.store.logEntry(task.id, inReviewBenign, undefined, deps.getRunContextFor(task.id));
        await deps.persistTokenUsage(task.id);
        return;
      }
      if (genuinePauseAbort && await deps.handleStaleInReviewParsePauseAbortReplay(live, result, abortProvenance, pausedAborted, deps.userCanceledTaskIds.has(task.id), resumeLanesMemo)) {
        return;
      }
      if (genuinePauseAbort && await deps.handleStaleInReviewPlanPauseAbortReplay(live, result, abortProvenance, pausedAborted, deps.userCanceledTaskIds.has(task.id), resumeLanesMemo)) {
        return;
      }
      if (genuinePauseAbort) {
        /*
        FNXC:WorkflowLifecycle 2026-06-15-01:45:
        FN-6478: a graph exit during an in-progress pause is recoverable by explicit unpause, but the same exit after the task has already left in-progress strands the workflow graph. Preserve userPaused and autoMerge:false review parking; surface non-in-progress paused exits as operator-actionable failures without moving the task backward or re-enqueueing execution.

        FNXC:WorkflowLifecycle 2026-06-17-03:48:
        FN-6568: merge-seam aborts are not pause provenance. A non-paused merge-node failure must bypass this operator-action pause branch so FN-6528/FN-6531/FN-6534/FN-6537-style failures route to bounded auto-merge retry instead of being parked failed with mergeRetries=NULL.

        FNXC:WorkflowLifecycle 2026-06-17-23:32:
        FN-6625: completion-finalize aborts are teardown artifacts after a completed/no-commit execution has already advanced to in-review. Without excluding that provenance, the FN-6614 execute-node tail failure was mislabeled as an operator-action pause abort and re-parked failed.
        */
        // FNXC:WorkflowLifecycle 2026-07-12-09:05: check `live.paused` BEFORE the
        // bare pausedAborted marker — a task-pause park that survived teardown
        // (preservePause, FN-7851) is operator intent, not an engine-internal
        // abort, and must be labeled as such so the benign re-queue log below
        // does not misreport it as engine churn.
        const pauseProvenance = live.userPaused
          ? "explicit user pause"
          : abortProvenance === "global-pause"
            ? "global pause"
            : live.paused
              ? "task pause"
              : pausedAborted
                ? "engine abort during pause/resume"
                : "task pause";
        // Typed discriminant for the engine-internal abort case (mirrors the
        // `pauseProvenance === "engine abort during pause/resume"` arm above):
        // a generic (`hard-cancel`/`engine-abort`, KB-PROV 2026-07-26) teardown that is
        // NOT a user pause or global pause. Used
        // to gate the auto-continue branch so the gate cannot silently drift if
        // the human-readable provenance label is ever revised.
        const isEngineInternalAbort =
          pausedAborted && !live.paused && !live.userPaused && abortProvenance !== "global-pause";
        if (live.column !== failureLanes.wip) {
          // FN-6782: a pause/resume abort that has left the task back in `todo`
          // is benign — the work is simply re-queued for a fresh dispatch, not
          // stranded. Parking it `status: "failed"` (operator action required)
          // here is what caused the retry storm: the scheduler re-dispatches the
          // todo task, this branch re-fires on the still-set pausedAborted
          // marker, and it re-parks instantly with no backoff. Treat `todo` like
          // the in-progress benign case: clear the abort marker so the next
          // dispatch starts clean, log, and return WITHOUT parking failed. The
          // operator-action failure is preserved only for genuinely stranded
          // non-todo columns (e.g. in-review), per FN-6478.
          if (live.column === await resolveReboundColumnFor(deps.store, task.id)) {
            deps.clearPausedAborted(task.id);
            // FNXC:WorkflowLifecycle 2026-06-20-00:00: FN-6782 leak fix — a task
            // parked back to `todo` must not keep pinning its in-memory worktree
            // slot. The execute() finally does not delete activeWorktrees on this
            // early-return path, so without this release the slot leaks — a `todo`
            // task stays a maxWorktrees holder and concurrency-blocks the whole
            // queue (the FN-6756 "in todo yet still a holder, maxWorktrees=3/3"
            // symptom). Mirror clearPhantomExecutorBinding's release semantics.
            // Safe here: handleGraphFailure is terminal for this run (no seam
            // re-entry), and the next dispatch re-acquires a fresh worktree.
            deps.activeWorktrees.delete(task.id);
            // FNXC:WorkflowLifecycle 2026-06-20-22:42: FN-6782 follow-up — an
            // "engine abort during pause/resume" is NOT an operator action: the
            // engine tore down in-flight work (hard-cancel via
            // abortInFlightTaskWork) while the workflow graph run was ending and
            // the task got re-queued to todo. Bouncing it back through todo for
            // a fresh scheduler dispatch is observable churn and used to fire a
            // spurious failure notification. Instead, continue the agent session
            // automatically by re-executing in place, bounded by the same
            // graphResumeRetryCount budget + backoff as the transient-resume
            // path (and reset to 0 on the next clean graph completion, executor
            // ~4242) so a genuinely wedged task still falls through to the benign
            // re-queue after MAX retries rather than looping with no backoff.
            // Scoped strictly to the engine-internal abort provenance: an
            // explicit user pause / global pause / task pause that landed in todo
            // must still wait for an explicit resume (the benign re-queue below).
            // The graphResumeRetryCount budget is deliberately SHARED with the
            // transient-resume-after-restart path (executor ~6850): both are
            // "the graph run ended transiently, re-run it" recoveries, and a
            // single combined cap is the belt-and-suspenders guard the
            // executor-retry-storm tests assert against. The count is reset to 0
            // only on a clean graph completion (~4242) — NOT on the benign
            // fallback below, so a still-wedged task that exhausts the budget
            // stops auto-continuing instead of looping (resetting here would
            // reintroduce a slower storm).
            if (isEngineInternalAbort) {
              const priorRetries = live.graphResumeRetryCount ?? 0;
              if (priorRetries < MAX_TRANSIENT_GRAPH_RESUME_RETRIES) {
                const nextRetries = priorRetries + 1;
                const retryMessage = `Workflow graph run ended during ${pauseProvenance} — auto-continuing the agent session (${nextRetries}/${MAX_TRANSIENT_GRAPH_RESUME_RETRIES}) instead of re-queueing to todo`;
                executorLog.log(`${task.id}: ${retryMessage}`);
                await deps.store.logEntry(task.id, retryMessage, undefined, deps.getRunContextFor(task.id));
                // Emit the Auto-recovered marker BEFORE clearing status so the
                // status-clearing updateTask's task:updated event already carries
                // the recovery log — NotificationService.maybeSuppressTransientFailedNotification
                // (recoveredStatus path) then proactively cancels any pending
                // failure timer rather than relying on the race-contingent
                // fire-time re-check.
                await deps.store.logEntry(task.id, "Auto-recovered: engine-internal pause/resume abort — retrying agent session, failure notification suppressed", undefined, deps.getRunContextFor(task.id));
                await deps.store.updateTask(task.id, { graphResumeRetryCount: nextRetries, status: null, error: null }, deps.getRunContextFor(task.id));
                await deps.persistTokenUsage(task.id);
                const scheduleRetry = () => {
                  // Re-fetch at fire time: the snapshot is up to
                  // TRANSIENT_GRAPH_RESUME_RETRY_BACKOFF_MS stale, and the direct
                  // execute() bypasses the scheduler's pause filter (we cleared
                  // pausedAborted at the top of this branch). If a user paused,
                  // moved, or deleted the task during the backoff window, abort
                  // the auto-continue and leave it to normal scheduling so we
                  // never resume work the user just parked.
                  void (async () => {
                    try {
                      const resumeTask = await deps.store.getTask(task.id);
                      if (
                        resumeTask.deletedAt
                        || resumeTask.paused
                        || resumeTask.userPaused
                        || resumeTask.column !== await resolveReboundColumnFor(deps.store, task.id)
                      ) {
                        executorLog.log(
                          `${task.id}: skipping pause-abort auto-continue — task is now ${resumeTask.deletedAt ? "deleted" : resumeTask.paused || resumeTask.userPaused ? "paused" : `in '${resumeTask.column}'`} at retry fire time`,
                        );
                        return;
                      }
                      await deps.execute(resumeTask);
                    } catch (err) {
                      executorLog.error(`Failed pause-abort internal retry for ${task.id}:`, err);
                    }
                  })();
                };
                if (TRANSIENT_GRAPH_RESUME_RETRY_BACKOFF_MS > 0) {
                  const handle = setTimeout(scheduleRetry, TRANSIENT_GRAPH_RESUME_RETRY_BACKOFF_MS);
                  handle.unref?.();
                } else {
                  setTimeout(scheduleRetry, 0).unref?.();
                }
                return;
              }
              // Note: the count is left at MAX (not reset here) deliberately, so
              // this task stops auto-continuing until a clean graph completion
              // resets it (~4242). Because the budget is SHARED with the
              // transient-resume-after-restart path (~6869), a task that already
              // burned retries there starts here with a smaller auto-continue
              // budget — and vice versa. That cross-draining is intentional: a
              // single combined cap across both transient-recovery paths is what
              // bounds runaway re-runs, even if it means a repeatedly
              // hard-cancelled task that never completes cleanly exhausts the
              // shared budget and falls back to plain todo re-queueing.
              executorLog.warn(`${task.id}: engine abort during pause/resume exhausted ${MAX_TRANSIENT_GRAPH_RESUME_RETRIES} internal retries — falling back to benign todo re-queue`);
            }
            // FNXC:WorkflowLifecycle 2026-07-12-09:05: a row still carrying a
            // pause park (paused/userPaused) is NOT "cleared for normal
            // scheduling" — the scheduler skips it until an explicit unpause.
            // Say so, or the log contradicts the board (FN-7851 misdiagnosis).
            const todoBenign = live.paused || live.userPaused
              ? `Workflow graph run ended during ${pauseProvenance} with task parked in todo — benign, paused awaiting explicit unpause`
              : `Workflow graph run ended during ${pauseProvenance} with task re-queued to todo — benign, cleared for normal scheduling`;
            executorLog.log(`${task.id}: ${todoBenign}`);
            await deps.store.logEntry(task.id, todoBenign, undefined, deps.getRunContextFor(task.id));
            // FNXC:WorkflowLifecycle 2026-06-20-19:58: reconcile a stale
            // persisted failure with the benign reclassification. A pause-abort
            // parked `status:"failed"` on an earlier non-todo observation stays
            // dispatchable (scheduler.ts filters column+paused, NOT status) and
            // re-enters this branch in `todo`; `recoverPausedAbortFailures` that
            // would clear it is suppressed during global/engine pause
            // (self-healing.ts). Leaving the row failed contradicts the benign
            // log: the board shows it failed AND the deferred failure
            // notification fires (notification-service fire-time check sees
            // status === "failed"). Clear status/error here so the row matches
            // the log, then emit an `Auto-recovered:`-prefixed entry so
            // NotificationService.maybeSuppressTransientFailedNotification
            // PROACTIVELY cancels the pending failure timer on the task:updated
            // event (recoveredStatus path) — rather than relying only on the
            // fire-time re-check, which is race-contingent when
            // failureNotificationDelayMs is near 0. The prefix is the documented
            // contract for self-healing recovery logs (see self-healing.ts /
            // project-engine.ts). Scoped to the actual-clear path so the common
            // no-failure benign re-queue is not mislabeled as a recovery.
            if (live.status != null || live.error != null) {
              await deps.store.updateTask(task.id, { status: null, error: null }, deps.getRunContextFor(task.id));
              await deps.store.logEntry(task.id, "Auto-recovered: cleared stale pause-abort failure on todo re-queue — failure notification suppressed", undefined, deps.getRunContextFor(task.id));
            }
            await deps.persistTokenUsage(task.id);
            return;
          }
          /*
          FNXC:WorkflowLifecycle 2026-07-12:
          A pause-abort whose task already reached a terminal SUCCESS column is
          benign teardown, not an operator problem. The live-acceptance repro:
          the workflow merge boundary hard-cancels the in-flight executor
          session when it moves the task in-progress → in-review
          (abort-in-flight provenance=engine-abort, formerly hard-cancel — KB-PROV 2026-07-26), the AI merge then lands and
          the task advances to done — and only afterwards does the aborted
          graph run reach this sink, where it logged "Workflow graph failure
          surfaced ... operator action required; retry or explicitly
          unpause/resume" on a task that finished perfectly. The `status:
          "failed"` write below was already guarded for workflow Complete, but the
          alarming operator-action log entry (and its warn) still fired on
          every auto-merged task. Treat Complete like the todo benign
          case: clear the abort marker, release the worktree slot, log a
          benign completion note, and never emit the PAUSE_ABORT_PARK markers
          (so self-healing's recoverPausedAbortFailures has nothing to chase).
          */
          if ((await resolveTerminalColumnsFor(deps.store, live.id)).includes(live.column)) {
            deps.clearPausedAborted(task.id);
            deps.activeWorktrees.delete(task.id);
            const doneBenign = `Workflow graph run ended during ${pauseProvenance} after the task already completed ('${live.column}') — benign, no action needed`;
            executorLog.log(`${task.id}: ${doneBenign}`);
            await deps.store.logEntry(task.id, doneBenign, undefined, deps.getRunContextFor(task.id));
            await deps.persistTokenUsage(task.id);
            return;
          }
          const failedNode = result.visitedNodeIds[result.visitedNodeIds.length - 1] ?? "unknown";
          // FNXC:WorkflowLifecycle 2026-06-20-00:00: build the parked-failure
          // message from the shared markers so self-healing's recoverPausedAbortFailures
          // predicate cannot drift out of sync with this text (PR #1687 review).
          const message = `${PAUSE_ABORT_PARK_ERROR_MARKER} ${pauseProvenance} in '${live.column}' at node '${failedNode}' — ${PAUSE_ABORT_PARK_OPERATOR_MARKER}; retry or explicitly unpause/resume after inspecting the task`;
          executorLog.warn(`${task.id}: ${message}`);
          await deps.store.logEntry(task.id, message, undefined, deps.getRunContextFor(task.id));
          if (live.status == null && live.error == null) {
            await deps.store.updateTask(task.id, { error: message, status: "failed" }, deps.getRunContextFor(task.id));
          }
          await deps.persistTokenUsage(task.id);
          return;
        }
        const benignMessage = "Workflow graph run ended while task is paused — pause state preserved";
        executorLog.log(`${task.id}: ${benignMessage} (${pauseProvenance})`);
        await deps.store.logEntry(task.id, benignMessage, undefined, deps.getRunContextFor(task.id));
        return;
      }
      const failedNode = result.visitedNodeIds[result.visitedNodeIds.length - 1];
      const mergeGraphFailure = isMergeGraphFailure(failedNode);
      const failureValue = graphFailureValue(result);
      /*
      FNXC:StepDependencyValidation 2026-10-01-02:31:
      Foreach validates persisted/parser-supplied edges before allocating an instance. Its typed
      refusal is a plan-repair boundary, not an executor failure: preserve the diagnostic for
      triage and return before generic retry or terminal graph-failure handling can obscure it.
      */
      if (
        !live.paused
        && !live.userPaused
        && !live.deletedAt
        && typeof failureValue === "string"
        && failureValue.startsWith("invalid-plan-dependency:")
      ) {
        const diagnostic = failureValue.slice("invalid-plan-dependency:".length).trim() || "Invalid step dependency graph";
        /*
        FNXC:StepDependencyDiagnostics 2026-12-12-02:42 (RUFU-1019):
        The status-only version of this branch was measured unclaimed: `needs-replan` written where the
        card stood left an execution-lane card with no planning claimant at all (triage's planning
        discovery scans the planning lane only). The disposition now opens the door through the shared
        helper -- the same primitive and registry the zero-step arm uses -- and the branch keeps deciding
        on `failureValue` ALONE: the foreach producer refuses pre-dispatch with an empty visited list, so
        reading `failedNode` or the visited list here would drop that producer on the floor. The literal
        stays inline byte-identically; the producer's own note records that the consumer matches the
        literal it has always matched on.
        */
        try {
          await reboundPlanRefusalToPlanningLane(deps, live, {
            reason: "plan-invalid-step-dependencies",
            subject: "Step dependency validation rejected the plan",
            movedDetail: diagnostic,
            movedGuidance: "The plan itself needs revision, so the card returned to the planning lane for a rewrite whose step dependencies must form a valid DAG.",
            warn: `invalid plan dependency rebound to planning as needs-replan: ${diagnostic}`,
          });
        } catch (reboundErr) {
          /*
          A rebound failure must NOT fall through to the generic ladder: `failed` is never written on any
          arm of this path, because a plan defect is not an execution failure the overseer may retry. The
          cleanup below runs for every outcome so the generic ladder cannot also disposition the card.
          */
          executorLog.warn(
            `${live.id}: failed to rebound dependency-refused plan to planning: ${reboundErr instanceof Error ? reboundErr.message : String(reboundErr)}`,
          );
        }
        deps.activeWorktrees.delete(live.id);
        await deps.persistTokenUsage(live.id);
        return;
      }
      const nodeError = graphFailureNodeErrorText(result);
      const recoveryCode = result.context?.["workflow:merge-boundary-recovery-code"];
      const recoveryMissingIds = result.context?.["workflow:merge-boundary-missing-instance-ids"];
      const recoveryNonTerminalNodeId = result.context?.["workflow:merge-boundary-non-terminal-node-id"];
      const boundaryEvidence = failureValue === MERGE_BOUNDARY_RECOVERY_VALUE
        && (recoveryCode === "no-node-result" || recoveryCode === "non-terminal-node-result" || recoveryCode === "missing-foreach-instances")
        && Array.isArray(recoveryMissingIds) && recoveryMissingIds.every((id) => typeof id === "string")
        ? {
            code: recoveryCode,
            missingInstanceIds: recoveryMissingIds,
            nonTerminalNodeId: typeof recoveryNonTerminalNodeId === "string" ? recoveryNonTerminalNodeId : undefined,
          }
        : undefined;
      /*
      FNXC:DuplicateIntake 2026-08-01-19:24:
      Defense in depth for FN-8704: if a card slipped into WIP with PROMPT.md = only
      `DUPLICATE: FN-####`, the graph dies at the parse node. Parked `failed` in WIP
      re-ran forever on Retry. Rebound to needs-replan with feedback instead of
      terminal failed so triage rewrites a real plan. Primary gate is scheduler
      filesystem validation; this recovers cards already past admission.
      */
      if (
        !live.paused
        && !live.userPaused
        && !live.deletedAt
        && typeof failedNode === "string"
        && (failedNode === "parse" || failedNode.endsWith(":parse") || failedNode.includes("parse-steps") || failureValue === "parse-error" || failureValue === "missing-implementation-steps")
      ) {
        try {
          const tasksDir = typeof deps.store.getTasksDir === "function"
            ? deps.store.getTasksDir()
            : join(deps.rootDir, ".fusion", "tasks");
          const promptContent = await readFile(getPromptPath(tasksDir, live.id), "utf-8").catch(() => "");
          const redirectReason = nonExecutableDuplicateRedirectReason(promptContent, live.title);
          if (redirectReason) {
            const duplicateResolution = resolveExplicitDuplicateMarker(promptContent, live.title);
            const marker = duplicateResolution.marker;
            await deps.store.updateTask(live.id, {
              status: null,
              error: null,
            }, deps.getRunContextFor(live.id));
            const feedback = marker
              ? `Execution parse rejected non-executable duplicate redirect (DUPLICATE: ${marker.canonicalId}). Write a full plan body; do not re-emit only DUPLICATE: ${marker.canonicalId}.`
              : `Execution parse rejected conflicting duplicate redirects (${redirectReason}). Correct the title or PROMPT.md before writing a full plan body.`;
            await deps.store.logEntry(
              live.id,
              "AI spec revision requested",
              feedback,
              deps.getRunContextFor(live.id),
            );
            await deps.store.logEntry(
              live.id,
              "Parse node failed on duplicate redirect — retained in the current execution lane for repair",
              redirectReason,
              deps.getRunContextFor(live.id),
            );
            executorLog.warn(`${live.id}: ${redirectReason} — retained for in-place execution repair`);
            deps.activeWorktrees.delete(live.id);
            await deps.persistTokenUsage(live.id);
            return;
          }
          /*
          FNXC:PlanArtifactIntegrity 2026-11-13-09:55 (RUFU-693):
          Second parse sub-case: the plan published, but the artifact yields ZERO executable steps, so the node
          refused to build a step list (`missing-implementation-steps`). Before this branch the card fell through
          to generic graph-failure handling and was terminalized `failed` in its implementation lane, where it
          held a branch, a worktree and a file-scope lease while the planner overseer re-spent retries on a
          deterministic answer (measured on RUFU-518: 55 `overseer:intervention` rows in 24h).

          Both halves are required, and the ORDER of the claim is the lesson:
          - `needs-replan`, not `failed`, because a `failed` card has no automatic planning claimant
            (`triage.ts`), so the terminal status was what stranded it; and
          - an actual return to the planning lane, because the planning claimant reads that lane and not the
            card's status from wherever it happens to sit. Measured after deploying a status-only version of
            this fix: the card stayed `needs-replan` in `in-progress` for 8+ minutes with no claimant at all,
            and triage started a planner under a minute after the same row reached its planning lane. Parking
            in place therefore converts a loud wedge into a quiet one, which is the FN-8923 shape ("invisible
            to BOTH lanes"), not a fix. The move goes through `moveTaskToReplanColumn` -- the primitive Plan
            Review REVISE uses -- under the reason registered for exactly this crossing, so no second move
            authority is created; an earlier draft of this card opened no door at all and was reverted on
            that measurement.
          - If the move cannot happen (the workflow declares no planning lane, or the destination refuses at
            capacity) the card is still held `needs-replan` in place rather than terminalized, because `failed`
            is never the honest answer to a plan defect. `moveTaskToReplanColumn` answers `undefined` for both
            causes without distinguishing them, so the History sentence names both as alternatives instead of
            guessing.
          */
          if (failureValue === "missing-implementation-steps") {
            try {
              /*
              FNXC:StepDependencyDiagnostics 2026-12-12-02:42 (RUFU-1019):
              The three-outcome disposition is now the shared helper both plan-refusal arms call. The
              `receivedBytes` clause stays this arm's own input, computed from the PROMPT.md this guard
              already read -- the helper never re-reads it.
              */
              const receivedBytes = Buffer.byteLength(promptContent, "utf8");
              await reboundPlanRefusalToPlanningLane(deps, live, {
                reason: "parse-missing-implementation-steps",
                subject: "Parse found no executable step (missing-implementation-steps)",
                movedDetail: `${receivedBytes} received bytes`,
                movedGuidance: "The plan itself needs revision, so the card returned to the planning lane for a rewrite that must declare its steps as '### Step N: <title>' headings.",
                warn: "parse found no executable step -- rebound to planning as needs-replan",
              });
              deps.activeWorktrees.delete(live.id);
              await deps.persistTokenUsage(live.id);
              return;
            } catch (reboundErr) {
              executorLog.warn(
                `${live.id}: failed to rebound zero-step plan to planning: ${reboundErr instanceof Error ? reboundErr.message : String(reboundErr)}`,
              );
            }
          }
        } catch (replanErr) {
          executorLog.warn(
            `${live.id}: failed to rebound non-executable duplicate prompt after parse failure: ${replanErr instanceof Error ? replanErr.message : String(replanErr)}`,
          );
        }
      }
      /*
      FNXC:WorkflowExecutionOwnership 2026-07-28-09:40 (U8 / R3):
      The execution-policy ladder below — the FN-7863/FN-7926 dispatch-loop gate, the FN-7996
      tool-failure retry, and the FN-7998 escalation — decided the task's own lifecycle by
      naming `"todo"` and `"in-progress"` literally. Under any workflow that renames those
      columns the whole ladder was unreachable and its failure was SILENT in the worst
      direction: the `live.column !== wip` guard below classified a card sitting in its own
      implementation column as "already advanced — no further action needed", so the graph
      failure was swallowed, no status was written, and the scheduler re-dispatched the same
      doomed run. Nothing failed; the retry budgets, the escalation, and the bounded
      terminalization simply never ran.

      Resolve ONCE per failure and thread the pair through the ladder. One IR read per graph
      failure: this is a terminal recovery path, not an enumeration loop.

      FNXC:WorkflowExecutionOwnership 2026-07-28-14:05 (U8 / R3, PR #2497 review — greptile P1):
      THE FALLBACK IS PER-WORKFLOW, NEVER PER-ROLE. The first cut wrote `columns?.hold ?? "todo"`,
      which conflates two different situations: "no workflow could be resolved" and "this
      workflow resolved fine and simply declares no hold column". Only the first justifies the
      legacy literal. For the second, substituting `todo` invents a column the workflow does not
      declare — and node-target escalation then PERSISTS it, stranding the card somewhere the
      board cannot route and defeating the scheduler node re-resolution the escalation exists
      for. U1 returns `undefined` per missing role precisely so a caller cannot borrow an
      unrelated column; `?? "todo"` threw that guarantee away one line after asking for it.

      So:
        - IR unresolvable          -> the legacy literals, i.e. exactly pre-conversion behavior.
        - IR resolved              -> `resolveReboundTarget` (KTD-10: hold -> intake -> first
                                      column), which can only ever name a DECLARED column, and
                                      `undefined` for wip when the workflow declares none.

      A `wipColumn` of `undefined` is not a wildcard — every gate below treats "I cannot prove
      where the wip column is" as "do not take the shortcut", so an unprovable card terminalizes
      VISIBLY rather than being swallowed by the already-advanced branch. Fail closed toward the
      operator seeing the failure.

      The two literals that remain are ONLY the unresolvable-workflow fallback, and they are the
      same pre-conversion values `resolveReboundColumnFor` already falls back to at its ~16
      executor call sites — this adds no new rule and no new reachable-by-a-valid-workflow
      literal. They are legacy-compat for a task whose workflow cannot be read at all, and they
      belong to the same sweep that retires `resolveReboundColumnFor`'s own `?? "todo"` when U11
      removes the column; they are deliberately NOT a per-role default, which is what made the
      first cut wrong.
      */
      let lifecycleIr: WorkflowIr | undefined;
      try {
        lifecycleIr = await resolveWorkflowIrForTask(deps.store, task.id);
      } catch {
        lifecycleIr = undefined;
      }
      const wipColumn = lifecycleIr ? resolveLifecycleColumns(lifecycleIr)?.wip : "in-progress";
      const holdColumn = lifecycleIr ? resolveReboundTarget(lifecycleIr) : "todo";
      /*
      FNXC:WorkflowExecutionOwnership 2026-07-29-18:55 (U8 / R4):
      COMPAT PATH for user-authored graphs, deliberately named. Every BUILT-IN shape declares the
      `outcome:review-pending` edge, so a built-in run never reaches here — it routed to its park
      node and ended. A custom workflow without the edge falls through to its generic `failure`
      edge and lands here, where the handoff the implementation phase used to perform inline
      happens instead. For those graphs this is a relocation, not an elimination: the transition is
      still executor-performed. What changes is that it is one named classifier in the failure
      ladder rather than a call buried two thousand lines into a session loop.
      */
      if (graphRunReportedPendingReview(result, failureValue)) {
        const compatMessage = "Implementation stopped on a pending review — parking in review (this workflow does not route the review-pending outcome)";
        executorLog.log(`${task.id}: ${compatMessage}`);
        await deps.store.logEntry(task.id, compatMessage, undefined, deps.getRunContextFor(task.id));
        await deps.handoffTaskToReview(live, "executor-exit-while-review-pending");
        await deps.persistTokenUsage(task.id);
        return;
      }
      const executeNodeSelfRequeued = failedNode === "execute" && deps.graphExecuteSelfRequeued.has(task.id);
      if (failedNode === "execute" && ((holdColumn !== undefined && live.column === holdColumn) || executeNodeSelfRequeued)) {
        /*
        FNXC:WorkflowLifecycle 2026-06-23-12:03:
        The graph execute node delegates to the authoritative executor. If that inner executor requeues the task to todo for self-heal/retry, the outer graph failure must not override it by parking the task in review.

        FNXC:WorkflowLifecycle 2026-06-23-21:19:
        Also honor the in-process self-requeue marker. Upgrade/restart races and minimal stores can return a stale `in-progress` live row even after the inner executor already moved the task to `todo`; stale reads must not strand progressing tasks in review.

        FNXC:WorkflowLifecycle 2026-07-12-00:00:
        FN-7863: the scheduler's wall-clock dispatchStormCount guard only increments when re-dispatches happen inside its short window; slow execute→pause-abort→todo loops reset that counter every cycle. Count this funnel by execution-progress signature instead, warn early for board-visible monitoring, and terminalize only non-paused live tasks after the bounded no-progress cap while preserving worktree/branch/step progress.

        FNXC:WorkflowLifecycle 2026-07-12-23:14:
        FN-7926 diverts completed-but-blocked rows before the FN-7863 counter increments. A stable all-done step signature plus unresolved dependency/blockedBy is a waiting state, not an implementation no-progress loop; park it with the specific blocker and let self-healing advance it when `getTaskCompletionBlocker` clears.
        */
        const completionBlocker = await deps.getTaskCompletionBlocker(live);
        if (completionBlocker && await deps.parkCompletedBlockedTask(live, completionBlocker, "execute-requeue")) {
          await deps.persistTokenUsage(task.id);
          return;
        }
        const { signature, madeForwardProgress } = buildExecuteRequeueLoopHighWaterSignature(live, live.executeRequeueLoopSignature);
        const nextCount = madeForwardProgress || live.executeRequeueLoopSignature == null
          ? 1
          : (live.executeRequeueLoopCount ?? 0) + 1;
        if (live.executeRequeueLoopCount !== nextCount || live.executeRequeueLoopSignature !== signature) {
          await deps.store.updateTask(task.id, {
            executeRequeueLoopCount: nextCount,
            executeRequeueLoopSignature: signature,
          }, deps.getRunContextFor(task.id));
        }
        if (nextCount === EXECUTE_REQUEUE_LOOP_VISIBLE_THRESHOLD) {
          const warningMessage = `Execution dispatch loop building: ${nextCount}/${MAX_EXECUTE_REQUEUE_LOOP_CYCLES} no-progress execute re-queues`;
          executorLog.warn(`${task.id}: ${warningMessage}`);
          await deps.store.logEntry(task.id, warningMessage, undefined, deps.getRunContextFor(task.id));
        }
        const canTerminalizeExecuteLoop = live.userPaused !== true
          && live.paused !== true
          && !(await resolveTerminalColumnsFor(deps.store, live.id)).includes(live.column);
        if (nextCount >= MAX_EXECUTE_REQUEUE_LOOP_CYCLES && canTerminalizeExecuteLoop) {
          const terminalError = `${EXECUTION_DISPATCH_LOOP_EXHAUSTED_PREFIX}: execute node re-queued task to todo ${nextCount} times with no forward progress (last value=${failureValue ?? "no-value"}). No further automatic retries will run. Manually retry, decompose, or rescope the task.`;
          await deps.store.updateTask(task.id, {
            status: "failed",
            error: terminalError,
            executeRequeueLoopCount: nextCount,
            executeRequeueLoopSignature: signature,
          }, deps.getRunContextFor(task.id));
          /*
           * FNXC:WorktreeLiveness 2026-11-12-03:36 (RUFU-609): the dispatch-loop cap is this arm's
           * run-ending park — "No further automatic retries will run" — so its ownership claim is over
           * and the binding goes here, immediately after the awaited unconditional terminal write (the
           * arm's own landed signal: no fence and no catch, so a throw propagates past the release) and
           * before the FN-9172 telemetry, matching that block's stated ordering reason "updateTask has
           * already landed". The worktree/branch/step columns stay untouched above: the operator's
           * Manual Retry resumes from them and re-registers through `addActiveWorktree`.
           */
          deps.activeWorktrees.delete(task.id);
          /*
           * FNXC:RunAudit 2026-08-20-03:02:
           * FN-9172 keeps terminal-park telemetry bounded because updateTask has already landed;
           * an audit failure must not skip persistTokenUsage or this branch's return.
           */
          await emitBoundedRunAudit(deps.store, {
            taskId: task.id,
            agentId: "executor",
            runId: generateSyntheticRunId("execution-dispatch-loop", task.id),
            domain: "database",
            mutationType: "task:execution-dispatch-loop-terminalized",
            target: task.id,
            metadata: {
              taskId: task.id,
              cycleCount: nextCount,
              maxCycles: MAX_EXECUTE_REQUEUE_LOOP_CYCLES,
              progressSignature: signature,
              failureValue: failureValue ?? null,
            },
          });
          executorLog.warn(`${task.id}: ${terminalError}`);
          await deps.store.logEntry(task.id, terminalError, undefined, deps.getRunContextFor(task.id));
          await deps.persistTokenUsage(task.id);
          return;
        }
        const benignMessage = `Workflow graph execute node ended after executor re-queued task to todo (${failureValue ?? "no-value"}) — executor recovery preserved`;
        executorLog.log(`${task.id}: ${benignMessage}`);
        await deps.store.logEntry(task.id, benignMessage, undefined, deps.getRunContextFor(task.id));
        await deps.persistTokenUsage(task.id);
        return;
      }
      if (mergeGraphFailure && (failureValue === "implementation-incomplete" || failureValue === MERGE_BOUNDARY_RECOVERY_VALUE)) {
        /*
        FNXC:WorkflowMergeRecovery 2026-09-20-18:37:
        The direct merge primitive and retry boundary share this recovery entry.
        Only the typed evidence-gap result may authorize the named review-to-WIP
        remediation; ordinary implementation-incomplete failures keep their
        existing in-place-only lifecycle containment.
        */
        if (await deps.routeImplementationIncompleteMergeGraphFailure(live, failedNode ?? "unknown", failureValue, boundaryEvidence)) {
          return;
        }
      }
      if (mergeGraphFailure && !isTerminalMergeGraphFailureValue(failureValue) && await deps.routeGraphMergeFailureToRetry(live, result, abortProvenance)) {
        return;
      }
      if (mergeGraphFailure && isTerminalMergeGraphFailureValue(failureValue) && !(await resolveTerminalColumnsFor(deps.store, live.id)).includes(live.column)) {
        const message = `Workflow graph terminal merge failure at node '${failedNode ?? "unknown"}' (${failureValue}) — operator action required`;
        executorLog.warn(`${task.id}: ${message}`);
        await deps.store.logEntry(task.id, message, undefined, deps.getRunContextFor(task.id));
        const outcome = live.status == null && live.error == null ? "parked" as const : "already-terminal" as const;
        if (outcome === "parked") {
          await deps.store.updateTask(task.id, { error: message, status: "failed" }, deps.getRunContextFor(task.id));
          /*
           * FNXC:WorktreeLiveness 2026-11-12-03:36 (RUFU-609): every value this arm terminalizes
           * (`isTerminalMergeGraphFailureValue`: merge-boundary-unproven plus the conflict / contamination /
           * foreign-base / retry-exhausted family) is an operator-action park that ends the run, so the
           * release keys on the branch that PERFORMS the write plus that write resolving — never on
           * `outcome` alone and never on the failure value. The `already-terminal` branch writes nothing
           * and keeps the binding: that row belongs to another disposition, often a replacement dispatch
           * that re-registered under the same taskId key, and a stale delete would evict its holder.
           */
          deps.activeWorktrees.delete(task.id);
        }
        if (failureValue === MERGE_BOUNDARY_UNPROVEN_VALUE) {
          /*
          FNXC:RunAudit 2026-08-20-02:00:
          FN-9168 records this reachable graph-terminal merge-boundary-unproven park exactly once.
          Other terminal merge failures remain unchanged. The bounded emitter contains audit failure
          and hangs after the status write, so observability cannot alter or wedge the park.
          */
          await emitMergeBoundaryUnprovenParked(deps.store, {
            taskId: task.id,
            nodeId: failedNode ?? "unknown",
            failureValue,
            source: "graph-terminal-park",
            priorColumn: live.column,
            priorStatus: live.status,
            outcome,
            runId: deps.getRunContextFor(task.id)?.runId,
          });
        }
        await deps.persistTokenUsage(task.id);
        return;
      }
      if (failedNode === "parse" && failureValue === "pin-mismatch" && await deps.routeResetParsePinMismatchToRetry(live)) {
        return;
      }
      if (await deps.routeRetryableRemediationGraphFailureToPreMergeFix(live, failedNode, failureValue)) {
        return;
      }
      if (await deps.routeGraphFailureToExecutionResume(live, failedNode ?? "unknown", failureValue, resumeLanesMemo, undefined, nodeError)) {
        return;
      }
      /*
      FNXC:WorkflowExecutionOwnership 2026-07-28-14:10 (U8 / R3, PR #2497 review):
      `wipColumn === undefined` means the workflow declares no implementation column, so there
      is no evidence the card "already advanced" past one. Swallowing the failure on a guess is
      the exact silent-loss this conversion exists to remove — require a KNOWN wip column before
      taking the benign shortcut.
      */
      if (wipColumn !== undefined && live.column !== wipColumn) {
        const failedPreMergeStep = latestFailedPreMergeWorkflowStep(live);
        if (failedPreMergeStep) {
          /*
          FNXC:SyncMerge0924 2026-09-24-06:55 (merge origin/main 67c7d80531 → main):
          FN-9373's raw no-verdict re-seed for this sink is intentionally absent: the verdict-less
          block below is this line's owning lane — same seed primitive, plus the persisted per-gate
          three-strike budget and `task:merge-unrun-pre-merge-gate-rerouted` audit that the sink
          contract requires. An unbudgeted seed here would defeat the exhaustion park.
          */
          /*
          FNXC:LifecycleContainment 2026-08-30-12:57:
          A graph route may end in review without traversing its remediation edge. Before parking a
          blocking failed gate, use the same producer that live review uses; Code Review's fallback
          guarantees a malformed REVISE still has one executable Fix step rather than a dead card.
          */
          /*
          FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
          Step 5, the intake's item 4. This read used to end `.catch(() => undefined)`, so an infrastructure
          failure produced the same `workflowIr` as a card with no workflow — and `undefined` here feeds
          `resolveStepReopenPolicy`, whose default answer is "nothing is pending", which is exactly the
          judgement that lets a dead gate look like no gate. The swallow is replaced by the reported failure
          the sibling `lifecycleIr` read at the top of this handler already practises; the value stays
          `undefined` for the downstream default, but the pass no longer passes silently, and the History line
          says which read failed rather than leaving the operator to guess.
          */
          let workflowIr: Awaited<ReturnType<typeof resolveWorkflowIrForTask>> | undefined;
          try {
            workflowIr = await resolveWorkflowIrForTask(deps.store, task.id);
          } catch (error) {
            await reportUnrunGateSinkFailure(deps, task.id, error, "workflow-ir-read");
          }
          const stepReopenPolicy = resolveStepReopenPolicy(workflowIr);
          /*
          FNXC:ReviewRemediation 2026-11-18-01:26 (RUFU-516):
          The round-provenance input both guard legs below share, derived from the failing row this
          block had ALREADY resolved — no new lookup and no new authority. Feeding
          `hasPendingReviewRemediationWork` here is what produced the RUFU-290 stall: that predicate
          answers "has this workflow got a remediation model", and under the default `reopen-trailing`
          policy an ordinary leftover `pending` step satisfies it, so the sole producer was never
          called and the card was condemned by a checklist item that was never a fix round.
          */
          const remediationRoundProven = isReviewRemediationRoundProven(live, failedPreMergeStep);
          /*
          FNXC:ReviewRemediationOwner 2026-12-07-21:09 (RUFU-516):
          The producer leg below is gated on three NAMED lines rather than the fused
          `hasScheduledReviewRemediationWork` sibling, so each of the four breakout arms (a)-(d) of
          the Surface Enumeration is readable and testable at the gate itself:
          - `structuralPending`: a structural `Fix:` remediation step is pending — a remediation round
            provably exists for SOME gate, so the producer is not re-triggered (arm a);
          - `trailingOnlyPending`: under the `reopen-trailing` policy an ordinary leftover `pending`
            step exists. On its own this is NOT a remediation round (it is the checklist item that
            produced the RUFU-290 stall), so it skips the producer only when `roundProven` proves a
            round was published for THIS failing gate (arm b); with the round unproven the producer is
            called (arm c);
          - `roundProven` is the shipped witness `remediationRoundProven` above.
          With no pending step at all both lines are false and the producer is called exactly as today
          (arm d). The fused sibling keeps its meaning at the verdict-less leg and the other ordering
          guards; only this widened leg is split.
          */
          const structuralPending = hasPendingRemediationWork(live);
          const trailingOnlyPending = stepReopenPolicy === "reopen-trailing"
            && (live.steps ?? []).some((step) => step.status === "pending");
          /*
          FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217, AC1 — graph-failure sink, hazard-3):
          A verdict-less failed gate row means the gate CRASHED — no reviewer opinion exists — so the
          recovery is a fresh GATE RUN, not review remediation: `requestPreMergeOptionalStepFix` below
          would ask the executor to fix findings that were never authored and park the card exactly
          like RUFU-204's (its remediation feedback would be "(no feedback captured)"). The FN-9243
          reseed lane owns admission and its budget: it only seeds gates classified verdict-less or
          missing, refuses while a continuation is active, and stops seeding once the persisted
          per-task per-gate rerun budget is spent OR once this gate's continuation-hold ledger is spent
          on abandoned holders (RUFU-490 `continuation-hold-budget-exhausted`, which declines the seed
          for the same standing holder `active-continuation` names). The same resolver trio as the
          unrun-gate block below runs here — one resolution per failure, so blocker and reroute decide
          from identical evidence. A DECLINED seed (budget spent, active continuation, spent hold
          ledger, or resolve failure) falls through to the pre-existing "remediation was not scheduled"
          park with that message byte-identical to the authored-REVISE answer (AC3), skipping remediation
          because there is no authored opinion to remediate.
          */
          let verdictlessRerunDeclined = false;
          if (isVerdictLessFailedGateRow(failedPreMergeStep)
            && live.column === failureLanes.review
            && !live.paused
            && !hasScheduledReviewRemediationWork(live, { stepReopenPolicy, remediationRoundProven })) {
            let reroute: Awaited<ReturnType<typeof rerouteUnrunPreMergeGateToReview>> | undefined;
            let resolvedGateCount: number | undefined;
            try {
              const gate = await resolvePreMergeGateForTask(deps.store, live.id, live.enabledWorkflowSteps, live);
              resolvedGateCount = gate.requiredPreMergeStepIds.size;
              const settings = await deps.store.getSettings();
              const mergeContent = await captureMergeContentDescriptor(live, { workspaceRootDir: deps.rootDir, settings });
              reroute = await rerouteUnrunPreMergeGateToReview(deps.store, live, {
                requiredPreMergeStepIds: gate.requiredPreMergeStepIds,
                mergeContent,
                reseedLane: "graph-failure-verdictless-sink",
              });
            } catch {
              reroute = undefined;
            }
            if (reroute) {
              // AC5: the park-routing decision is auditable, ids/counts/fixed outcomes only.
              await emitBoundedRunAudit(deps.store, {
                taskId: task.id, agentId: "graph-failure", runId: generateSyntheticRunId("graph-failure", task.id), domain: "database",
                mutationType: "task:merge-unrun-pre-merge-gate-rerouted", target: task.id,
                metadata: { taskId: task.id, nodeId: reroute.nodeId, workflowStepId: reroute.workflowStepId, reason: reroute.reason, source: "graph-failure", missingGateCount: resolvedGateCount },
              });
            }
            if (reroute?.rerouted) {
              const message = `Workflow graph re-seeded for a re-run of pre-merge gate '${reroute.nodeId ?? "unknown"}' whose last run died without a verdict`;
              executorLog.warn(`${task.id}: ${message}`);
              await deps.store.logEntry(task.id, message, undefined, deps.getRunContextFor(task.id));
              // FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958): the second announce site; the stamp
              // is idempotent, so this pass still counts exactly one attempt.
              if (reroute.nodeId) {
                await stampGateReseedAnnouncedPass({
                  store: deps.store,
                  taskId: task.id,
                  gateId: reroute.nodeId,
                  lane: "graph-failure-verdictless-sink",
                  attempt: reroute.reseedAttempt,
                });
              }
              return;
            }
            /*
            FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
            Step 3's mirrored arm. This sink already narrates every other decline through the "remediation
            was not scheduled" park below it, so an exhausted budget must not join that crowd: the sentence
            below names a revision to run, and there is no revision to run when the gate's own re-seed budget
            is spent. Parking here keeps ONE meaning for one card state across both sinks and both classes.
            */
            if (reroute && !reroute.rerouted && reroute.reason === "rerun-budget-exhausted" && reroute.nodeId) {
              const parked = await authorGateReseedExhaustionPark({
                store: deps.store,
                task: live,
                gateId: reroute.nodeId,
                attempts: reroute.reseedAttempts ?? 0,
                nodeId: reroute.nodeId,
                missingGateCount: resolvedGateCount,
                runContext: deps.getRunContextFor(task.id),
              });
              if (parked !== "declined") return;
            }
            verdictlessRerunDeclined = true;
          }
          let remediationProducerInvoked = false;
          /*
          FNXC:ReviewRemediationWitnessHonesty 2026-12-18-17:38 (RUFU-902):
          One report per graph run, filled by the producer before any of its returns and read by the
          park classifier below. The caller used to hold only `remediationProducerInvoked` and could
          not tell an explained decline from a vanished one; the report closes G4 by carrying the
          witness-honest `narrated` flag (Step 2) into the park sentence (Step 3). Declared here,
          outside the body ceiling the executor-lifecycle-ownership ledger counts, and passed to all
          three producer call sites so every fall-through path reports its facts.
          */
          const remediationDeclineReport: PreMergeRemediationDeclineReport = { called: true, scheduled: false, narrated: false };
          if (live.column === failureLanes.review
            && !live.paused
            && !verdictlessRerunDeclined
            && reviewRemediationProducerShouldRun({ structuralPending, trailingOnlyPending, roundProven: remediationRoundProven })) {
            /*
            FNXC:LifecycleContainment 2026-08-30-13:36:
            This backstop is an AUTOMATIC remediation attempt, so it owes the same admission claim as
            the self-healing sweep. Unclaimed, a graph failure racing that sweep could append a second
            remediation wave, bounce twice, or write a second "explained once" refusal for one review
            input. It therefore claims the exact failed round, drives the hand-off from the claimed
            in-transaction snapshot, and releases on success or retains on a genuine decline. Losing
            the claim — to a live owner, or to a durable refusal already recorded for this same round
            — is SILENT: the owner narrates that round's outcome, and a second park message here would
            be the duplicate operator noise this task exists to remove.
            */
            /*
            FNXC:ReviewRemediation 2026-08-31-09:00:
            NO CLAIM. This backstop RE-TRIGGERS the single remediation producer; it is not a second
            writer, so it has nothing to arbitrate.

            The claim FN-267 added here bought a BOUNDED problem -- a duplicate remediation wave,
            capped by the revision budget -- at the price of an UNBOUNDED one: any admission that was
            not `claimed`/`unkeyable` returned in silence, and the caller's own "remediation was not
            scheduled" message sits BELOW that return, so it never fired. The card died with a
            blocking review and an empty timeline. Measured: the claim signature separated its fields
            with NUL, PostgreSQL rejects NUL (SQLSTATE 22P05), so from the hour FN-267 landed no claim
            could be written at all and FN-270/FN-273 sat blocked overnight while every isolated part
            looked correct.

            What FN-267 genuinely fixed -- a rerun bounced before its fix steps existed -- lives in
            the ordering guard (`hasPendingReviewRemediationWork` plus the deterministic Fix-step
            fallback), which is untouched. Ordering comes from the code path; the claim only ever
            added arbitration between writers that should not both exist.

            Plan Review is the shape being restored: ONE producer, and recovery that re-triggers it
            rather than duplicating it. Its recovery sweeps re-seed the card at its node and stop
            there, which is why Plan Review has never needed a claim, a fence, or a refusal marker --
            and why its REVISE round completed normally on the very card this one stranded.
            */
            const scheduled: boolean = await (async () => {
              remediationProducerInvoked = true;
              return deps.requestPreMergeOptionalStepFix(task.id, live, {
                nodeId: failedPreMergeStep.workflowStepId,
                stepName: failedPreMergeStep.workflowStepName || failedPreMergeStep.workflowStepId,
                feedback: failedPreMergeStep.output ?? "(no feedback captured)",
                phase: failedPreMergeStep.phase ?? "pre-merge",
                status: failedPreMergeStep.status,
                verdict: failedPreMergeStep.verdict,
                reviewKind: failedPreMergeStep.reviewKind,
                findings: failedPreMergeStep.findings,
              }, { report: remediationDeclineReport });
            })();
            /*
            FNXC:ReviewRemediation 2026-08-31-09:00:
            A decline now falls through to the "remediation was not scheduled" park below, which is
            the operator-facing message that the claim's silent returns used to skip over entirely.
            */
            if (scheduled) return;
          }
          /*
          FNXC:PlanReviewOutsideReviewProducer 2026-12-14-10:15 (RUFU-1448):
          The plan-review-REVISE-outside-review-lane arm, placed BEFORE Door 3 on purpose: the
          delivery proof degrades open for a pre-execution card (no checkout to measure), so it
          can never schedule this class, and without this arm the run ends at the
          `producer-not-reached` park with manual retry as the only recovery. The producer call
          is the SAME one the review-lane leg uses; its `isPlanReview` branch owns every bound
          (REVISE-only, non-plan-defect refusal, the two revision ledgers, the unchanged-artifact
          exemption, the cap parks), so this arm adds no new disposition of its own. A decline
          falls through to the park below with `remediationProducerInvoked` already set — the
          honest `producer-declined` cause — and `planReviewArmDeclined` keeps Door 3 from
          re-invoking the same producer for the same row a second time.
          */
          let planReviewArmDeclined = false;
          if (planReviewReviseOutsideReviewLaneShouldScheduleFix({
            outsideReviewLane: live.column !== failureLanes.review,
            planReviewGate: failedPreMergeStep.workflowStepId === "plan-review"
              || failedPreMergeStep.workflowStepName === "Plan Review",
            reviseVerdict: failedPreMergeStep.verdict === "REVISE",
            paused: live.paused === true,
            roundProven: remediationRoundProven,
          })) {
            const scheduledPlanReview: boolean = await (async () => {
              remediationProducerInvoked = true;
              return deps.requestPreMergeOptionalStepFix(task.id, live, {
                nodeId: failedPreMergeStep.workflowStepId,
                stepName: failedPreMergeStep.workflowStepName || failedPreMergeStep.workflowStepId,
                feedback: failedPreMergeStep.output ?? "(no feedback captured)",
                phase: failedPreMergeStep.phase ?? "pre-merge",
                status: failedPreMergeStep.status,
                verdict: failedPreMergeStep.verdict,
                reviewKind: failedPreMergeStep.reviewKind,
                findings: failedPreMergeStep.findings,
              }, { report: remediationDeclineReport });
            })();
            if (scheduledPlanReview) return;
            planReviewArmDeclined = true;
          }
          /*
          FNXC:ReviewEntryDeliveryProof 2026-12-07-21:52 (RUFU-516, Door 3):
          The outside-review arm. The review-lane producer leg above is clamped to the review column,
          so a card standing elsewhere with an AUTHORED failed gate row never reached a producer: the
          run fell past the unrun-gate re-seed (verdict-less or missing rows only) and the fall-through
          claimed a crossing that never happened. When the delivery proof MEASURES a refusal here —
          zero own commits, no accepted justification — the review is unearned and the remediation
          producer is scheduled through the same call the review-lane leg uses, so the card gets a
          fix round instead of a sentence. A producer decline falls through to the park below with the
          same textual discipline and an honest decline cause (`remediationProducerInvoked` is set, so
          the cause is never the false `producer-not-reached`). An allow, an absent provider, or a
          provider that could not answer leaves today's path byte-identical.
          */
          let outsideReviewProof: ReviewEntryDeliveryProofVerdict | undefined;
          if (
            deps.reviewEntryDeliveryProof
            && live.column !== failureLanes.review
            && !live.paused
            && !remediationRoundProven
            /*
            FNXC:PlanReviewOutsideReviewProducer 2026-12-14-10:15 (RUFU-1448):
            A declined plan-review arm already asked this producer about this row; measuring a
            delivery proof that can no longer influence a schedule is waste, not contract.
            */
            && !planReviewArmDeclined
            && typeof failedPreMergeStep.verdict === "string"
            && failedPreMergeStep.verdict.length > 0
          ) {
            try {
              outsideReviewProof = await deps.reviewEntryDeliveryProof(live);
            } catch {
              // A provider that throws is a provider that could not measure: degrade open.
              outsideReviewProof = undefined;
            }
          }
          if (
            /*
            FNXC:PlanReviewOutsideReviewProducer 2026-12-14-10:15 (RUFU-1448):
            A declined plan-review arm above already asked this exact producer about this exact
            row; Door 3 must not ask it twice. For every other gate class the flag is false and
            this predicate runs byte-identically.
            */
            !planReviewArmDeclined
            && reviewFailureOutsideReviewLaneShouldScheduleFix({
              outsideReviewLane: live.column !== failureLanes.review,
              authoredVerdict: typeof failedPreMergeStep.verdict === "string" && failedPreMergeStep.verdict.length > 0,
              paused: live.paused === true,
              roundProven: remediationRoundProven,
              proof: outsideReviewProof,
            })
          ) {
            const refusalCode: ReviewEntryDeliveryProofRefusalCode =
              outsideReviewProof && !outsideReviewProof.allowed ? outsideReviewProof.code : "no-commits-no-claim";
            const refusalText = reviewEntryDeliveryRefusalText({ gate: "graph-failure", code: refusalCode });
            executorLog.warn(`${task.id}: ${refusalText.action} (gate=graph-failure code=${refusalCode}) — outside-review failed gate, scheduling the remediation producer`);
            try {
              await deps.store.logEntryOnce(task.id, {
                action: refusalText.action,
                outcome: refusalText.outcome,
                dedupeKey: `review-entry-refused:${refusalCode}`,
                windowMs: WEDGE_RENOTIFY_COOLDOWN_MS,
              });
            } catch {
              // The narration never changes the decision: the producer call below is the repair.
            }
            await emitBoundedRunAudit(deps.store, {
              taskId: task.id,
              agentId: "graph-failure",
              runId: generateSyntheticRunId("review-entry-delivery-proof", task.id),
              domain: "database",
              mutationType: "task:column-entry-refused-review-role",
              target: task.id,
              metadata: { taskId: task.id, gate: "graph-failure", code: refusalCode },
            });
            const scheduledOutsideReview: boolean = await (async () => {
              remediationProducerInvoked = true;
              return deps.requestPreMergeOptionalStepFix(task.id, live, {
                nodeId: failedPreMergeStep.workflowStepId,
                stepName: failedPreMergeStep.workflowStepName || failedPreMergeStep.workflowStepId,
                feedback: failedPreMergeStep.output ?? "(no feedback captured)",
                phase: failedPreMergeStep.phase ?? "pre-merge",
                status: failedPreMergeStep.status,
                verdict: failedPreMergeStep.verdict,
                reviewKind: failedPreMergeStep.reviewKind,
                findings: failedPreMergeStep.findings,
              }, { report: remediationDeclineReport });
            })();
            if (scheduledOutsideReview) return;
            /*
            FNXC:ReviewRemediation 2026-08-31-09:00:
            A decline falls through to the park below exactly as the review-lane decline does — same
            sentence discipline, same named owner — with `remediationProducerInvoked` already set, so
            the decline cause this seam reports is honest about the producer having been asked.
            */
          }
          const stepName = failedPreMergeStep.workflowStepName || failedPreMergeStep.workflowStepId || "Unknown";
          /*
          FNXC:ReviewRemediationOwner 2026-11-18-01:26 (RUFU-516):
          Three changes in one block, all measured on the live exemplar RUFU-290:
          - the sentence names the guard that fired instead of asserting an absence its own premise
            had just denied;
          - the remedy is the owner sentence (or the checkout remedy when the acquisition itself
            failed before any verdict existed), so a decline always arrives with an actor and an
            action;
          - the park writes a VISIBLE state through the same idempotent shape the terminal
            merge-failure arm above uses, so no review-lane card with a blocking failed gate can end
            `status = None` + `error = None`. The stable token prefixes both the History line and the
            error so one grep answers "how many cards were declined an owner, and by which guard".
          */
          const decline = classifyReviewLaneRemediationDecline({
            paused: live.paused === true,
            verdictlessRerunDeclined,
            remediationRoundProven,
            retainedRefusal: failedPreMergeStep.remediationRefusedReason,
            producerInvoked: remediationProducerInvoked,
            /*
            FNXC:ReviewRemediationCriticalGate 2026-12-18-17:38 (RUFU-902):
            The failed row's findings gate the bypass offer (withholding it against an unresolved
            critical finding and naming the count), and the producer report decides which decline
            residue variant the sentence carries. Both derive through the canonical leaf so the
            boolean and the named count cannot disagree.
            */
            producerReport: remediationDeclineReport,
            ...reviewLaneRemediationCriticalGate(failedPreMergeStep.findings),
          });
          const blockedMessage = `${REVIEW_GATE_REMEDIATION_UNSCHEDULED_PARK_PREFIX} Workflow graph run ended in '${live.column}' with failed pre-merge step '${stepName}' still blocking merge — ${decline.clause}`;
          executorLog.warn(`${task.id}: ${blockedMessage} (cause=${decline.cause})`);
          const remedy = isWorktreeAcquisitionFailure(failedPreMergeStep)
            ? await worktreeAcquisitionRemedy(deps, live)
            : decline.owner;
          await deliverRemediationDiagnostic(deps.store, {
            taskId: task.id,
            workflowStepId: failedPreMergeStep.workflowStepId,
            cause: decline.cause,
            message: blockedMessage,
            remedy,
            runContext: deps.getRunContextFor(task.id),
            agentId: "graph-failure",
          });
          /*
          FNXC:ReviewRemediationOwner 2026-11-18-01:26 (RUFU-516):
          Idempotence mirrors the terminal merge-failure arm one branch up: the write happens only
          while nobody else owns the row, so a card already carrying a park, a pause, or a handoff
          keeps the disposition that row belongs to instead of being overwritten by this one. The
          active-worktree release keys on the branch that PERFORMED the write and that write
          resolving, per RUFU-609 — the `already-terminal` branch keeps its binding for its own
          owner. No backward lifecycle move happens here: lifecycle containment still forbids this
          seam from pulling the card out of review, which is why the owner sentence names an operator
          action rather than a lane change.
          */
          const parkOutcome = decline.cause === "operator-paused"
            ? "pause-held" as const
            : (live.status == null && live.error == null ? "parked" as const : "already-terminal" as const);
          executorLog.warn(`${task.id}: review-lane remediation park disposition=${parkOutcome}`);
          if (parkOutcome === "parked") {
            await deps.store.updateTask(task.id, { status: "failed", error: `${blockedMessage} ${decline.owner}` }, deps.getRunContextFor(task.id));
            deps.activeWorktrees.delete(task.id);
          }
          return;
        }
        // FN-9243: failure after crossing into review must leave a producer for genuinely unrun gates.
        /*
        FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
        The blanket `.catch(() => undefined)` is gone. It made three different facts indistinguishable — a
        read that threw, a seed that threw, and a budget refusal — and every one of them then fell through to
        the "already advanced" sentence below. Now: a failed resolution is REPORTED (an error line plus a
        bounded audit row, Step 5) and the budget refusal parks (Step 3). The `.catch` survives only as a
        NARROW one that keeps the refusal visible, because a throw must not escape a failure handler that is
        already the last resort for a dead run.
        */
        let reroute: Awaited<ReturnType<typeof rerouteUnrunPreMergeGateToReview>> | undefined;
        let resolvedUnrunGateCount: number | undefined;
        try {
          const gate = await resolvePreMergeGateForTask(deps.store, live.id, live.enabledWorkflowSteps, live);
          resolvedUnrunGateCount = gate.requiredPreMergeStepIds.size;
          const settings = await deps.store.getSettings();
          const mergeContent = await captureMergeContentDescriptor(live, { workspaceRootDir: deps.rootDir, settings });
          reroute = await rerouteUnrunPreMergeGateToReview(deps.store, live, {
            requiredPreMergeStepIds: gate.requiredPreMergeStepIds,
            mergeContent,
            reseedLane: "graph-failure-unrun-sink",
          });
        } catch (error) {
          await reportUnrunGateSinkFailure(deps, task.id, error, "unrun-gate-reroute");
        }
        if (reroute?.rerouted) {
          const message = `Workflow graph re-seeded at unrun pre-merge gate '${reroute.nodeId ?? "unknown"}' after review-lane failure`;
          executorLog.warn(`${task.id}: ${message}`);
          await deps.store.logEntry(task.id, message, undefined, deps.getRunContextFor(task.id));
          /*
          FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
          This is one of the two sites where a re-seed pass ANNOUNCES itself, so it is where the durable floor
          is asserted. Idempotent by construction: the seam already charged this attempt, so the normal case
          writes NOTHING and one loop pass still raises the register by exactly one. It repairs the count when
          the seam's fenced write declined, which is the only reason a restarted process cannot simply forget
          the loop.
          */
          if (reroute.nodeId) {
            await stampGateReseedAnnouncedPass({
              store: deps.store,
              taskId: task.id,
              gateId: reroute.nodeId,
              lane: "graph-failure-unrun-sink",
              attempt: reroute.reseedAttempt,
            });
          }
          return;
        }
        /*
        FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
        Step 3 — the exhaustion park. Before this arm the class had NO disposition here: the seam refused,
        this sink ignored the refusal, and the card fell through to a sentence claiming it had advanced.
        The park writes `status` + `error` ONLY — no column move, no pause, no backward transition
        (lifecycle containment FN-207/FN-217) — and names the gate, the exhausted count and both remedies.
        It names a gate only when the refusal carried one; a node name is never invented here (RUFU-961 owns
        the sentinel class, and a fabricated gate id would send the operator to bypass a gate that does not
        exist).
        */
        if (reroute && !reroute.rerouted && reroute.reason === "rerun-budget-exhausted") {
          const gateId = reroute.nodeId;
          const attempts = reroute.reseedAttempts ?? 0;
          if (gateId) {
            const parked = await authorGateReseedExhaustionPark({
              store: deps.store,
              task: live,
              gateId,
              attempts,
              nodeId: gateId,
              missingGateCount: resolvedUnrunGateCount,
              runContext: deps.getRunContextFor(task.id),
            });
            if (parked !== "declined") return;
          }
          const unowned = `Workflow graph run ended with re-seed budget exhausted for required pre-merge gate `
            + `${attempts} attempts and no gate id reported — automatic re-seeding is stopped; retry the task to ` 
            + `re-arm the budget or bypass the named gate.`;
          executorLog.warn(`${task.id}: ${unowned}`);
          await deps.store.logEntry(task.id, unowned, undefined, deps.getRunContextFor(task.id));
          return;
        }
        /*
        FNXC:UnreportedDispatchBudget 2026-11-30-23:48 (RUFU-1258):
        This one line is what the operator of the filed card read fourteen times in three hours: every dead
        review dispatch ended in a History entry claiming the run had simply advanced and "no further action"
        was needed, while in fact the seed lane had just refused to re-run a gate whose dispatches keep dying
        before it speaks. Only the VALUE of `benignMessage` changes for that class - the two `logEntry` call
        sites below stay byte-identical - and nothing here parks the card, pauses it, or mails the operator:
        the card's own History is the surface, and RUFU-610's post-merge terminal notice plus RUFU-490's
        exhaustion line are the existing shapes this deliberately does not extend.
        */
        /*
        FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
        Step 5 — the "already advanced" sentence is now gated on its actual precondition, RE-READ from the
        store, instead of on the `live` snapshot this handler captured before a long run. The sentence is only
        honest if the card is STILL out of the implementation lane at the moment the sentence is written; a
        row that has come back since is a card that has not advanced at all, and telling the operator "no
        further action needed" about a card whose gate is still unrun is how a dead loop reads as a normal
        close. A re-read that fails is NOT treated as confirmation — an unreadable row cannot prove a claim
        about the row.

        RUFU-1258 already gated this sentence for its own class (`spentReroute === null`) and already gave
        `unreported-dispatch-budget-exhausted` its own stop line; that half of Step 5 was true on this base
        before this card opened and is deliberately not re-implemented here.
        */
        const spentReroute = reroute !== undefined && reroute.rerouted === false
          && reroute.reason === "unreported-dispatch-budget-exhausted" ? reroute : null;
        const advanceProof = spentReroute === null
          ? await readAdvanceProof(deps, task.id, wipColumn, failureLanes.review)
          : null;
        const benignMessage = spentReroute !== null
          ? unreportedDispatchStopLine(spentReroute.nodeId ?? "unknown", spentReroute.unreportedDispatches ?? 0)
          : advanceProof
            ? `Workflow graph run ended after task already advanced to '${advanceProof.column}' — no further action needed`
            : `Workflow graph run ended in an unresolved state for a task whose run failed after crossing into review `
              + `— the unrun-gate producer declined to re-seed (${reroute ? `reason ${reroute.reason}` : "the gate read failed, see the engine log"}). `
              + `Inspect the required pre-merge gates for this card; retry it to re-run the gate, or bypass the named gate when its review is known to be non-blocking.`;
        if (spentReroute !== null || !advanceProof) executorLog.warn(`${task.id}: ${benignMessage}`);
        else executorLog.log(`${task.id}: ${benignMessage}`);
        await deps.store.logEntry(task.id, benignMessage, undefined, deps.getRunContextFor(task.id));
        return;
      }
      if (isAwaitingGraphFailureValue(failureValue)) {
        /*
        FNXC:WorkflowLifecycle 2026-06-15-12:00:
        Awaiting-input and awaiting-CLI-approval workflow node values are resumable operator waits, not terminal execute failures. Classify the node value before the generic graph-failure sink so a stale or partially reloaded pause flag cannot park a legitimately runnable task in review with the execute-node symptom.
        */
        const benignMessage = `Workflow graph run ended awaiting ${failureValue === "awaiting-cli-approval" ? "CLI approval" : "user input"} at node '${failedNode ?? "unknown"}' — awaiting state preserved`;
        executorLog.log(`${task.id}: ${benignMessage}`);
        await deps.store.logEntry(task.id, benignMessage, undefined, deps.getRunContextFor(task.id));
        if (live.status !== failureValue || !live.paused) {
          await deps.store.updateTask(task.id, { status: failureValue, paused: true }, deps.getRunContextFor(task.id));
        }
        return;
      }
      if (isTransientResumeAfterRestartGraphFailure(live, result)) {
        const priorRetries = live.graphResumeRetryCount ?? 0;
        if (priorRetries < MAX_TRANSIENT_GRAPH_RESUME_RETRIES) {
          const nextRetries = priorRetries + 1;
          const benignMessage = `Transient resume-after-restart graph failure — auto-retrying (${nextRetries}/${MAX_TRANSIENT_GRAPH_RESUME_RETRIES}) instead of parking`;
          executorLog.warn(`${task.id}: ${benignMessage}`);
          await deps.store.logEntry(task.id, benignMessage, undefined, deps.getRunContextFor(task.id));
          await deps.store.updateTask(task.id, {
            graphResumeRetryCount: nextRetries,
            status: null,
            error: null,
          }, deps.getRunContextFor(task.id));
          /*
          FNXC:WorkflowLifecycle 2026-08-15-22:15 (restored post-wave-18, FN-6782 family): the scheduled
          retry must re-read the LIVE row at fire time and re-verify it is still in a safe WIP resume
          state. The peel had replaced this with an unguarded `execute(live)` on the stale snapshot, so a
          task deleted/paused/moved/parked/canceled — or one that already has an active run — between arming
          and firing would be re-dispatched anyway.
          */
          const scheduleRetry = () => {
            void (async () => {
              try {
                const resumeTask = await deps.store.getTask(task.id);
                const resumeFailureState = resumeTask as Task & { lastError?: unknown; failureReason?: unknown };
                if (
                  resumeTask.deletedAt
                  || resumeTask.paused
                  || resumeTask.userPaused
                  || deps.userCanceledTaskIds.has(task.id)
                  || resumeTask.status != null
                  || resumeTask.error != null
                  || resumeFailureState.lastError != null
                  || resumeFailureState.failureReason != null
                  || resumeTask.column !== failureLanes.wip
                  || (await resolveTerminalColumnsFor(deps.store, resumeTask.id)).includes(resumeTask.column)
                  || deps.executing.has(task.id)
                  || deps.activeSessions.has(task.id)
                  || deps.activeStepExecutors.has(task.id)
                  || deps.activeWorkflowStepSessions.has(task.id)
                  || deps.activeCliTaskSessions.has(task.id)
                  || deps.activeWorkflowGraphAbortControllers.has(task.id)
                  || deps.resumingUnpaused.has(task.id)
                  || deps.processWideGraphRouting.has(task.id)
                ) {
                  executorLog.debug(`${task.id}: skipping transient graph resume retry — task is no longer in a safe WIP resume state`);
                  return;
                }
                await deps.execute(resumeTask);
              } catch (err) {
                executorLog.error(`Failed transient graph resume retry for ${task.id}:`, err);
              }
            })();
          };
          if (TRANSIENT_GRAPH_RESUME_RETRY_BACKOFF_MS > 0) {
            const handle = setTimeout(scheduleRetry, TRANSIENT_GRAPH_RESUME_RETRY_BACKOFF_MS);
            handle.unref?.();
          } else {
            setTimeout(scheduleRetry, 0).unref?.();
          }
          return;
        }
      }
      /*
      FNXC:WorkflowRemediation 2026-07-01-23:40:
      Do NOT flag a still-executing task as failed. A `pre-merge-remediation` / `plan-replan` node (e.g. `code-review-remediation`) is a fire-and-forget async scheduler with no `failure` out-edge, so a failed re-arm (missing rehydrated failureContext after restart, remediation-not-scheduled, or an exhausted rework budget) bubbles out as the terminal graph outcome here. When a SEPARATE live agent session surface is still registered for this task, the previously-scheduled fix/reviewer is genuinely mid-flight — parking `status:"failed"` would surface a spurious "Task Failed" over live work. Preserve the row and let the live session drive its own terminal handoff instead. Scoped strictly to remediation nodes + a live session surface so genuine execute/merge terminal failures (and remediation failures with NO live session, e.g. a truly exhausted budget) still park exactly as before.

      FNXC:WorkflowRemediation 2026-07-21-22:56:
      Extend the same preserve rule to execute-family nodes when a SEPARATE live session surface exists. A losing raced graph (duplicate resume after plan-review) can terminate at steps#N:step-execute while a peer session still owns coding work; stamping status=failed arms overseer retry_step hard-cancels (FN-8471). Merge-region failures still park — they are not execute-family.
      */
      const isExecuteFamilyNode =
        failedNode === "execute"
        || failedNode === "step-execute"
        || failedNode?.endsWith(":step-execute") === true;
      if (deps.hasLiveTaskSessionSurface(task.id)) {
        const isRemediation = await deps.isRemediationGraphNode(task.id, failedNode);
        if (isRemediation || isExecuteFamilyNode) {
          const kind = isRemediation ? "remediation" : "execute";
          const benignMessage = `Workflow graph ended at ${kind} node '${failedNode ?? "unknown"}' while a live agent session is still executing — not flagging as failed; live session preserved`;
          executorLog.warn(`${task.id}: ${benignMessage}`);
          await deps.store.logEntry(task.id, benignMessage, undefined, deps.getRunContextFor(task.id));
          await deps.persistTokenUsage(task.id);
          return;
        }
      }
      /*
      FNXC:WorkflowExecutionOwnership 2026-09-15-22:51 (RUFU-237):
      Honor a completed handoff that already landed in the review lane (see `recordHandoffHonored`
      for the RUFU-217 sighting and the audit record). This is the LAST classifier before the
      terminal write, deliberately: FN-9243's unrun-gate reroute, RUFU-217's verdict-less re-run, and
      the remediation producers own the review lane ahead of it — and their whole block is skipped
      when the workflow yields no `wip` column (see `wipColumn`, whose `"in-progress"` fallback only
      covers the unresolvable-IR shape, not a valid IR that simply declares no wip trait). A
      completed+clean row in the RESOLVED review lane has no producer left to consult: the execution
      is over, so terminalizing it launders a delivered card into a spurious Task Failed.
      `autoMerge: false` makes the consequence sharper — in-review is terminal-until-human there, so
      it must never be rewritten by a stale signal.

      Placement is load-bearing in the other direction too: `isTaskWorkComplete` reads steps only and
      cannot see unrun workflow gates, so running this earlier would preempt FN-9243 — pinned by the
      executor-graph-failure-after-handoff test ("E"), which fails on any earlier placement.
      */
      if (isExecuteFamilyNode && isHandedOffAndWorkComplete(live, failureLanes.review)) {
        await recordHandoffHonored(deps, task.id, live.column, failedNode);
        await deps.persistTokenUsage(task.id);
        return;
      }
      const message = formatGraphFailureDiagnostic(failedNode, failureValue, nodeError);
      const settings = await deps.store.getSettings();
      const maxToolFailureRetries = resolveMaxConsecutiveToolFailureRetries(settings);
      if (maxToolFailureRetries > 0 && isExecuteFamilyNode && !live.paused && !live.userPaused && !live.deletedAt && live.column === wipColumn) {
        // Prefer the execution-local boundary; recovery paths refetch durable state rather than use the stale failure snapshot.
        const cursor = deps.graphToolFailureRunCursors.get(task.id) ?? (await deps.store.getTask(task.id))?.toolFailureDetectorLogCursor;
        const threshold = resolveConsecutiveToolFailureThreshold(settings);
        if (await deps.hasTrailingConsecutiveToolFailures(task.id, cursor, threshold)) {
          const claim = await deps.store.claimNextToolFailureRetry(task.id, cursor!, maxToolFailureRetries);
          if (claim.outcome === "claimed") {
            await deps.store.updateTask(task.id, { status: null, error: null }, deps.getRunContextFor(task.id));
            await deps.store.logEntry(task.id, `Consecutive tool-call failures — auto-retrying same model (${claim.attempt}/${maxToolFailureRetries}) instead of parking`, undefined, deps.getRunContextFor(task.id));
            await emitBoundedRunAudit(deps.store, { taskId: task.id, agentId: "executor", runId: generateSyntheticRunId("tool-failure-retry", task.id), domain: "database", mutationType: "task:execution-tool-failure-retry", target: task.id, metadata: { taskId: task.id, nodeId: failedNode ?? "unknown", attempt: claim.attempt, maxAttempts: maxToolFailureRetries, consecutiveToolFailures: threshold, mode: "same-model" } });
            const schedule = () => { void (async () => { const resume = await deps.store.getTask(task.id); if (resume && !resume.deletedAt && !resume.paused && !resume.userPaused && resume.column === wipColumn) await deps.execute(resume); })().catch((error) => executorLog.error(`${task.id}: tool-failure retry failed`, error)); };
            const delay = resolveConsecutiveToolFailureRetryBackoffMs(settings);
            setTimeout(schedule, delay).unref?.();
            return;
          }
          if (claim.outcome === "already-claimed-for-run") { await deps.store.getTask(task.id); return; }
          /*
          FNXC:ExecutorEscalation 2026-07-16-21:00:
          FN-7998 inserts exactly one opt-in recovery between FN-7996 exhaustion and the unchanged terminal park. Refetch before writing so a pause, deletion, or later run cannot inherit a costly model/node override from this stale graph result.
          */
          const escalationTarget = resolveExecutorEscalationTarget(settings);
          const hasModelTarget = escalationTarget.provider !== undefined && escalationTarget.modelId !== undefined;
          /*
          FNXC:WorkflowExecutionOwnership 2026-07-28-14:15 (U8 / R3, PR #2497 review — greptile P1):
          A node escalation is a REQUEUE: it parks the card back in the hold lane so the
          scheduler re-resolves the effective node. Without a declared requeue target there is
          nowhere legal to put it, and persisting an invented column is worse than not
          escalating — the card lands where the board cannot route it and the node is never
          dispatched. Degrade to the no-node-target shape (in-place retry, which is already how
          an enabled escalation with no usable target behaves) rather than writing an
          undeclared column.
          */
          const nodeTargetRequeueColumn = escalationTarget.nodeId !== undefined ? holdColumn : undefined;
          const hasNodeTarget = escalationTarget.nodeId !== undefined && nodeTargetRequeueColumn !== undefined;
          if (escalationTarget.nodeId !== undefined && nodeTargetRequeueColumn === undefined) {
            await deps.store.logEntry(task.id, "Node escalation downgraded to an in-place retry — this task's workflow declares no column to requeue into", undefined, deps.getRunContextFor(task.id));
          }
          let claimedEscalation = false;
          let priorEscalationRetryCount = 0;
          /*
          FNXC:ExecutorEscalation 2026-07-16-22:30:
          The one-shot latch is claimed under the TaskStore lock. Concurrent exhausted
          graph handlers for the same detector cursor must not both schedule an alternate
          run; a loser leaves the winner's in-progress row untouched.
          */
          await deps.store.updateTaskAtomic(task.id, (current) => {
            const ownsFailureRun = current.toolFailureDetectorLogCursor === cursor
              && current.column === wipColumn
              && !current.paused
              && !current.userPaused
              && !current.deletedAt;
            if (!ownsFailureRun || current.executorEscalationAttempted === true || !escalationTarget.enabled) return null;
            claimedEscalation = true;
            priorEscalationRetryCount = current.consecutiveToolFailureRetryCount ?? 0;
            return {
              ...(hasModelTarget ? { modelProvider: escalationTarget.provider, modelId: escalationTarget.modelId } : {}),
              ...(hasNodeTarget ? { nodeId: escalationTarget.nodeId, column: nodeTargetRequeueColumn } : {}),
              executorEscalationAttempted: true,
              /* FNXC:ExecutorEscalation 2026-07-16-22:40: Invalidate the exhausted run cursor before releasing the claim so concurrent stale handlers cannot park or audit the alternate execution; the alternate captures its own cursor at startup. */
              toolFailureDetectorLogCursor: null,
              status: null,
              error: null,
            };
          }, deps.getRunContextFor(task.id));
          if (claimedEscalation) {
            await deps.store.logEntry(task.id, "Same-model retries exhausted — escalating to alternate model/node (one attempt) instead of parking", undefined, deps.getRunContextFor(task.id));
            await emitBoundedRunAudit(deps.store, { taskId: task.id, agentId: "executor", runId: generateSyntheticRunId("escalation-retry", task.id), domain: "database", mutationType: "task:execution-escalation-retry", target: task.id, metadata: { taskId: task.id, nodeId: failedNode ?? "unknown", hasModelTarget, hasNodeTarget, priorConsecutiveToolFailureRetryCount: priorEscalationRetryCount } });
            if (!hasNodeTarget) {
              const scheduleEscalation = () => { void (async () => { const resumeTask = await deps.store.getTask(task.id); if (resumeTask && !resumeTask.deletedAt && !resumeTask.paused && !resumeTask.userPaused && resumeTask.column === wipColumn) await deps.execute(resumeTask); })().catch((error) => executorLog.error(`${task.id}: escalation retry failed`, error)); };
              const handle = setTimeout(scheduleEscalation, resolveConsecutiveToolFailureRetryBackoffMs(settings));
              handle.unref?.();
            }
            return;
          }

          /*
          FNXC:ExecutorToolFailureRetry 2026-07-16-20:45:
          Exhaustion belongs to the graph run that supplied `cursor`, not a later run
          that may have begun while this handler awaited its durable claim. Revalidate
          the cursor under TaskStore's per-task atomic lock while applying the terminal
          state; only that successful CAS may emit the exhaustion audit. This keeps an
          old terminal handler from parking a newer in-progress executor run.
          */
          let cursorOwnedTerminalPark = false;
          let escalationAttemptFailed = false;
          let escalationHadModelTarget = false;
          let escalationHadNodeTarget = false;
          await deps.store.updateTaskAtomic(task.id, (current) => {
            if (
              current.toolFailureDetectorLogCursor !== cursor
              || current.column !== wipColumn
              || current.paused
              || current.userPaused
              || current.deletedAt
              || current.status !== null
            ) {
              return null;
            }
            cursorOwnedTerminalPark = true;
            escalationAttemptFailed = current.executorEscalationAttempted === true;
            escalationHadModelTarget = current.modelProvider != null && current.modelId != null;
            escalationHadNodeTarget = current.nodeId != null;
            return { error: message, status: "failed" };
          }, deps.getRunContextFor(task.id));
          if (!cursorOwnedTerminalPark) return;
          // RUFU-323: this park landed, so the card is terminal — release its binding (see the
          // WorktreeLiveness note above the deps type for why the release belongs at the sink).
          deps.activeWorktrees.delete(task.id);
          if (await deps.store.markToolFailureRetryExhaustedAudit(task.id)) {
            await emitBoundedRunAudit(deps.store, { taskId: task.id, agentId: "executor", runId: generateSyntheticRunId("tool-failure-retry-exhausted", task.id), domain: "database", mutationType: "task:execution-tool-failure-retry-exhausted", target: task.id, metadata: { taskId: task.id, nodeId: failedNode ?? "unknown", attempts: maxToolFailureRetries, limit: maxToolFailureRetries, outcome: "terminal-park" } });
          }
          if (escalationAttemptFailed) {
            await emitBoundedRunAudit(deps.store, { taskId: task.id, agentId: "executor", runId: generateSyntheticRunId("escalation-exhausted", task.id), domain: "database", mutationType: "task:execution-escalation-exhausted", target: task.id, metadata: { taskId: task.id, nodeId: failedNode ?? "unknown", hadModelTarget: escalationHadModelTarget, hadNodeTarget: escalationHadNodeTarget } });
          }
          executorLog.warn(`${task.id}: ${message}`);
          await deps.store.logEntry(task.id, message, undefined, deps.getRunContextFor(task.id));
          await deps.persistTokenUsage(task.id);
          return;
        }
      }
      if (live.executorEscalationAttempted === true) {
        const failureCursor = task.toolFailureDetectorLogCursor;
        let escalationTerminalParked = false;
        let escalationHadModelTarget = false;
        let escalationHadNodeTarget = false;
        /*
        FNXC:ExecutorEscalation 2026-07-16-22:35:
        Once the durable escalation latch is set, every terminal failure of that
        alternate run emits the exhaustion audit even if an operator disables the
        setting mid-run. Cursor ownership prevents an old concurrent handler from
        parking the newly scheduled alternate execution.
        */
        await deps.store.updateTaskAtomic(task.id, (current) => {
          if (
            current.toolFailureDetectorLogCursor !== failureCursor
            || current.column !== wipColumn
            || current.paused
            || current.userPaused
            || current.deletedAt
            || current.status !== null
          ) return null;
          escalationTerminalParked = true;
          escalationHadModelTarget = current.modelProvider != null && current.modelId != null;
          escalationHadNodeTarget = current.nodeId != null;
          return { error: message, status: "failed" };
        }, deps.getRunContextFor(task.id));
        if (!escalationTerminalParked) return;
        // RUFU-323: landed terminal park — release the binding (see the WorktreeLiveness note above
        // the deps type). A declined fence returned above and leaves the binding to its newer owner.
        deps.activeWorktrees.delete(task.id);
        await emitBoundedRunAudit(deps.store, { taskId: task.id, agentId: "executor", runId: generateSyntheticRunId("escalation-exhausted", task.id), domain: "database", mutationType: "task:execution-escalation-exhausted", target: task.id, metadata: { taskId: task.id, nodeId: failedNode ?? "unknown", hadModelTarget: escalationHadModelTarget, hadNodeTarget: escalationHadNodeTarget } });
      } else {
        /*
        FNXC:WorkflowExecutor 2026-09-15-23:31: RUFU-237 Step 5 — execute-family
        terminal writes re-check the handoff contract AT THE WRITE. The honor
        guard above ran many awaits earlier (settings read, tool-failure claim,
        backoff ladder, and the deferred chain fires up to 120 s later); between
        then and the fenced write the row can complete and move into the review
        lane. The callback is execute-family only: merge-boundary and other
        non-execute parks keep their existing behavior byte-identical.
        */
        const declineIfHandedOff = isExecuteFamilyNode
          ? (current: Task): boolean => !isHandedOffAndWorkComplete(current, failureLanes.review)
          : undefined;
        /*
        FNXC:WorktreeLiveness 2026-10-08-04:04 (RUFU-323):
        Release inside the reducer's committed path, NOT on `parked`: a resolved-but-declined fence
        (operator requeue moved `columnMovedAt`, a completed handoff, a pause, an already-terminal row)
        means a NEWER run or the review lane owns this card now, and deleting the entry would drop the
        binding out from under a live run. Same committed-signal rule as the three fenced-CAS parks.
        */
        const parked = await retryTerminalFailurePersistence(
          deps.store,
          task.id,
          message,
          deps.getRunContextFor(task.id),
          live.columnMovedAt,
          declineIfHandedOff,
          () => {
            deps.activeWorktrees.delete(task.id);
          },
        );
        if (!parked) {
          /*
          FNXC:MergeRetryReliability 2026-08-26-18:30 (Greptile P1 x6): during a
          persistent store outage the bounded backoff can exhaust while the task
          still sits in its lane. Keep re-attempting on a fixed interval until
          the row is durably terminal or the write's fence rejects it — no round
          cap, so a store that recovers hours later still finds the row parked
          instead of lane-resident with null status. Every re-attempt is exactly
          one fenced write: updateTaskAtomic's reducer re-checks the live row
          (deleted / already-terminal / paused) atomically, so no separate
          getTask probe exists — a probe could itself reject during the outage
          and, landing outside the retry branch, would end the chain. Run
          identity is fenced by STRICT equality with the id captured at
          exhaustion, and no chain is scheduled at all when no execution context
          exists then: two absent (undefined) contexts must never compare equal,
          or a stale handler could park freshly recovered or requeued work.
          resumeOrphaned() parks lane-resident null-status rows at restart.
          */
          /*
          FNXC:MergeRetryReliability 2026-09-04-01:51:
          columnMovedAt changes for every lane move, including operator requeue,
          making it the durable execution identity. Do not use updatedAt: logs and
          token usage mutate it without starting a new execution.
          */
          const capturedRunId = deps.getRunContextFor(task.id)?.runId;
          const capturedColumnMovedAt = live.columnMovedAt;
          // FNXC:MergeRetryReliability 2026-08-29-14:35 (Greptile round-9
          // Issue 1): the in-memory deferred chain dies with the engine — an
          // unref'd timeout has no durable ownership, so an exit during the
          // store outage discards the pending failed-state write and restart
          // recovery RE-RUNS a task that should have been parked. Persist the
          // terminal-park intent next to the task's own directory so restart
          // recovery (resumeOrphaned) can apply it instead of re-executing.
          // FNXC:MergeRetryReliability 2026-08-29-16:52 (CodeRabbit L1331):
          // persist the intent on EVERY exhaustion path — including the
          // no-context branch below — so restart recovery parks the task even
          // when the deferred chain was never schedulable.
          const tasksDir = typeof deps.store.getTasksDir === "function"
            ? deps.store.getTasksDir()
            : join(deps.rootDir, ".fusion", "tasks");
          const deferredParkIntentPath = join(tasksDir, task.id, "deferred-terminal-park.json");
          // Fire-and-forget: the intent write must not delay scheduling the
          // deferred chain (a blocked fs would push the timer past the
          // retry window). If the filesystem is unavailable the in-memory
          // chain still runs; restart recovery simply loses the intent.
          // FNXC:MergeRetryReliability 2026-08-29-17:08 (CodeRabbit L1351):
          // hold the write promise and await it inside the deferred chain
          // before each rm, so a slow fs write cannot recreate the file
          // after the intent was settled.
          const intentWrite = writeFile(deferredParkIntentPath, JSON.stringify({ message, writtenAt: new Date().toISOString(), columnMovedAt: capturedColumnMovedAt }), "utf-8")
            .catch((intentError) => {
              executorLog.warn(`${task.id}: failed to persist deferred terminal-park intent: ${intentError instanceof Error ? intentError.message : String(intentError)}`);
            });
          if (capturedRunId === undefined) {
            executorLog.warn(`${task.id}: no execution context at exhaustion — skipping deferred terminal park (a null-status lane row is parked at restart)`);
          } else {
            const scheduleDeferredTerminalPark = (attempt: number): void => {
              const handle = setTimeout(() => {
                void (async function deferredTerminalParkAttempt() {
                  // FNXC:MergeRetryReliability 2026-08-29-17:40 (CodeRabbit L399):
                  // expose an observable in-flight marker so tests drive the fence
                  // from observed state instead of stack traces (rename/inlining
                  // or a deep async stack could silently disable the fence tests).
                  deps.deferredTerminalParksInFlight.add(task.id);
                  try {
                  const currentRunId = deps.getRunContextFor(task.id)?.runId;
                  // FNXC:MergeRetryReliability 2026-08-29-12:05 (Greptile round-4
                  // Issue 1): a cleared context (currentRunId === undefined) means
                  // normal execution teardown already happened and NO OTHER run
                  // owns the task — the lane-resident null-status row must still be
                  // parked now the store recovered. Skipping on undefined made
                  // recovery depend on an engine restart (resumeOrphaned), leaving
                  // the task lane-resident indefinitely.
                  // FNXC:MergeRetryReliability 2026-08-29-12:20 (Greptile round-8
                  // Issue 1): a cleared context is NOT sufficient proof of a dead
                  // run — a valid requeue also clears it while the task is live on
                  // some execution surface. Fence both ways: different ACTIVE run
                  // id, OR no run id but any live execution surface for the task
                  // (same surface list the transient resume retry uses), means a
                  // stale callback must not terminalize newer/requeued work.
                  const taskHasLiveExecutionSurface =
                    deps.executing.has(task.id)
                    || deps.activeSessions.has(task.id)
                    || deps.activeStepExecutors.has(task.id)
                    || deps.activeWorkflowStepSessions.has(task.id)
                    || deps.activeCliTaskSessions.has(task.id)
                    || deps.activeWorkflowGraphAbortControllers.has(task.id)
                    || deps.resumingUnpaused.has(task.id)
                    || deps.processWideGraphRouting.has(task.id);
                  if (
                    (currentRunId !== undefined && currentRunId !== capturedRunId)
                    || (currentRunId === undefined && taskHasLiveExecutionSurface)
                  ) {
                    // FNXC:MergeRetryReliability 2026-08-29-16:52 (CodeRabbit L1402):
                    // a skipped fence ends the chain — the file must not leak so a
                    // later restart parks work a NEWER run owns.
                    await intentWrite;
                    await rm(deferredParkIntentPath, { force: true }).catch(() => undefined);
                    return;
                  }
                let fencedParked = false;
                try {
                  await deps.store.updateTaskAtomic(task.id, (current) => {
                    if (
                      !current
                      || current.deletedAt
                      || current.status != null
                      || current.paused
                      || current.userPaused
                      || (typeof capturedColumnMovedAt === "string"
                        && typeof current.columnMovedAt === "string"
                        && current.columnMovedAt !== capturedColumnMovedAt)
                      // FNXC:WorkflowExecutor 2026-09-15-23:31: RUFU-237 Step 5 —
                      // same handoff fence as retryTerminalFailurePersistence:
                      // this chain can fire ~120 s after exhaustion, long after
                      // a benign completion handoff moved the row to review with
                      // a columnMovedAt stamp that may not be comparable.
                      || (declineIfHandedOff !== undefined && !declineIfHandedOff(current))
                    ) return null;
                    fencedParked = true;
                    return { error: message, status: "failed" };
                  }, deps.getRunContextFor(task.id));
                } catch (error) {
                  if (attempt % 10 === 0) {
                    executorLog.error(`${task.id}: deferred terminal persistence attempt ${attempt + 1} rejected (${error instanceof Error ? error.message : String(error)}) — re-attempting`);
                  }
                  scheduleDeferredTerminalPark(attempt + 1);
                  return;
                }
                // FNXC:MergeRetryReliability 2026-08-29-16:52 (CodeRabbit L1402):
                // reached only when the fenced write RESOLVED — either the row
                // was parked (fencedParked) or the reducer declined it (row
                // already terminal/deleted/paused). Both settle the intent:
                // dropped the durable marker so a later restart does not re-apply
                // stale terminal state.
                // FNXC:MergeRetryReliability 2026-08-29-17:08 (CodeRabbit L1351):
                // await the intent write BEFORE deleting it, so a slow fs write
                // cannot recreate the file after the chain settled the intent.
                await intentWrite;
                await rm(deferredParkIntentPath, { force: true }).catch(() => undefined);
                if (fencedParked) {
                  // RUFU-323: the deferred fenced park landed after store recovery — release the
                  // binding. A declined reducer (`fencedParked === false`) or a thrown write keeps it.
                  deps.activeWorktrees.delete(task.id);
                  executorLog.warn(`${task.id}: deferred terminal persistence parked the row after store recovery`);
                }
                  } finally {
                    deps.deferredTerminalParksInFlight.delete(task.id);
                  }
              })().catch((error) => executorLog.error(
                `${task.id}: deferred terminal persistence failed: ${error instanceof Error ? error.message : String(error)}`,
              ));
            }, process.env.VITEST || process.env.NODE_ENV === "test" ? 0 : 120_000);
            handle.unref?.();
            };
            scheduleDeferredTerminalPark(0);
          }
        }
      }
      executorLog.warn(`${task.id}: ${message}`);
      await deps.store.logEntry(task.id, message, undefined, deps.getRunContextFor(task.id));
      await deps.persistTokenUsage(task.id);
    } catch (err) {
      executorLog.error(
        `${task.id}: failed to park graph-failed task: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
}
