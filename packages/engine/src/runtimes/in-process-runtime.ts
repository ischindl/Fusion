import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type {
  TaskStore,
  Task,
  CentralCore,
  AgentStore,
  HeartbeatInvocationSource,
  AgentHeartbeatRun,
  PluginStore,
  PluginLoader,
  PluginLoaderOptions,
  MessageStore,
  RoutineStore,
  GithubIssueAction,
  CliSession,
  NotificationPayload,
  WorkflowWorkItem,
  WorkflowWorkItemState,
  WorkflowIr,
} from "@fusion/core";
import {
  AsyncCentralClaimStore,
  ChatStore,
  /* FNXC:HumanMergeApproval 2026-09-17-22:32: FN-514 delivery-hold release identity. */
  describeHumanMergeHoldSignature,
  isEphemeralAgent,
  isPlanReviewSatisfied,
  isTaskBlockedOnApproval,
  readHumanMergeHoldSignature,
  resolveWorkflowIrForTask,
  resolveTaskLifecycleColumns,
  /*
  FNXC:ForkedProductLine 2026-11-22-02:25 (RUFU-564):
  Returns with the archive branch of the `task:moved` listener: the bulk local delete of task-planner chat
  rows bypasses the per-session DELETE route's Stash hook, so the soft-delete of the matching Stash rows has
  to be fired here. It never throws by core contract.
  */
  bulkDeleteStashChatSessions,
  /* FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460): recycle re-attach skips the batch-1 sweep. */
  isRecycleReattachEnv,
  /* FNXC:DelegationNodeIdentity 2026-12-09-14:37 (RUFU-1412): a named node resolves its OWN registry row. */
  resolveConfiguredNodeName,
  resolveLocalRegistryNodeId,
  /* FNXC:FullEngineOwnership 2026-12-10-21:50 (RUFU-1412): remote row + assignments decide full vs slave. */
  resolveNodeRunMode,
  /* FNXC:PlanningConcurrencyCap 2026-12-12-14:31 (RUFU-1440): durable planning-session count + cap resolver. */
  countRunningPlanningSessions,
  resolveMaxPlanningConcurrencySetting,
  /* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): per-node planning-cap ladder resolver. */
  resolveNodePlanningCap,
} from "@fusion/core";
/* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): the resolution type both gates branch on. */
import type { NodePlanningCapResolution } from "@fusion/core";
/* FNXC:HumanMergeApproval 2026-09-17-22:32: FN-514 classifies the parked marker family it owns. */
import { isHumanMergeAdmissionHold } from "../executor/workflow-admission-hold.js";
/*
FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
The pump publishes its own progress mark so a release surface below the scheduler can say truthfully
whether a row it left armed will actually be dispatched. See `workflows/continuation-drain-progress.ts`.
*/
import { notePlanningContinuationDrainProgress } from "../workflows/continuation-drain-progress.js";
import { Scheduler } from "../scheduler.js";
/* FNXC:SlaveLaneScope 2026-12-10-01:30 (RUFU-1412): install the process task-scope for the non-scheduler lanes. */
import { setSlaveTaskScope } from "../node-task-scope.js";
import { isProjectRuntimeEnabled, RuntimeLaneGate } from "../runtime-lane-gate.js";
import { registerDefaultAgentPluginRunner, unregisterDefaultAgentPluginRunner } from "../pi.js";
import type { PrMonitor, PrComment } from "../merge/pr-monitor.js";
import type { PrInfo } from "@fusion/core";
import { TaskExecutor, type TaskExecutorOptions } from "../executor.js";
import { buildPrNodeDeps } from "../merge/pr-nodes.js";
import { isExperimentalFeatureEnabled } from "@fusion/core";
import { createAgentLogLaneActivityReader } from "../agents/agent-log-lane-activity-reader.js";
import { createCliAgentRuntime, type BootstrappedCliAgentRuntime } from "../cli-agent/runtime.js";
import { detectGitRepository, type GitRepoDetection } from "../worktree/worktree-pool.js";
import type { PlanningHandoffOutcome } from "../triage.js";
import { HeartbeatMonitor, HeartbeatTriggerScheduler, type WakeContext } from "../agent-heartbeat.js";
import { asWakeSignalKind } from "../heartbeat-wake-signals.js";
import { AutoClaimSnapshotManager } from "../scheduling/auto-claim-snapshot.js";
import { RoutineRunner, type RoutineRunnerOptions } from "../scheduling/routine-runner.js";
import { RoutineScheduler } from "../scheduling/routine-scheduler.js";
import { ReviewDispatchSweep } from "../scheduling/review-dispatch-sweep.js";
import { createAiPromptExecutor } from "../scheduling/cron-runner.js";
import type {
  ProjectRuntime,
  ProjectRuntimeConfig,
  RuntimeStatus,
  RuntimeMetrics,
  InFlightObservation,
  ProjectRuntimeEvents,
  RuntimeStopOptions,
} from "../project/project-runtime.js";
import {
  ISOLATION_BLOCKER_READ_TIMEOUT_MS,
  ISOLATION_BLOCKER_STORE_READ_TIMEOUT_MS,
  isolationDrainVoteIsSettled,
  resolveRuntimeIsolationBlockers,
  withBoundedRead,
  type IsolationBlockerAnswer,
  type IsolationBlockerReadStore,
  type WorktreeHolderHost,
} from "../project/isolation-transition-blockers.js";
import { runtimeLog } from "../logger.js";
import { installEnginePlatformTargetResolver } from "../util/platform-handoff-resolver.js";
import { getNotificationServiceForProject } from "../util/notifier.js";
import { StuckTaskDetector } from "../healing/stuck-task-detector.js";
import { UsageLimitPauser } from "../errors/usage-limit-detector.js";
import { CredentialInstanceRotator } from "../credential-instance-rotation.js";
import { createFusionAuthStorage } from "../auth/auth-storage.js";
import {
  SelfHealingManager,
  VALIDATOR_RUN_STALE_MAX_AGE_MS,
  type SelfHealingOptions,
  type OverlapBlockerRelease,
} from "../self-healing.js";
import { RestartRecoveryCoordinator } from "../healing/restart-recovery-coordinator.js";
import { MeshLeaseManager } from "../project/mesh-lease-manager.js";
import { PluginRunner } from "../plugins/plugin-runner.js";
import { MissionAutopilot } from "../missions/mission-autopilot.js";
import { MissionExecutionLoop } from "../missions/mission-execution-loop.js";
import { PLANNING_CONTINUATION_LEASE_MS, TriageProcessor } from "../triage.js";
import { decideNodeDispatch, validateProjectNodeMapping } from "../project/node-dispatch-validation.js";
import { attachAgentLinkSync } from "../agents/task-agent-sync.js";
import {
  isPlanningContinuationDispatchClaim,
  isTaskPlanningOrExecutionLive,
  planningContinuationDispatchLeaseOwner,
} from "../agents/planning-execution-liveness.js";
import { generateSyntheticRunId, type DatabaseMutationType } from "../util/run-audit.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { setImmediate as setImmediateCb } from "node:timers";
import { seedPreReleasePlanReviewContinuation, type PlanReviewSeedBailReason } from "../plan-review-continuation.js";
import {
  formatAdmissionCapacityQueuedReason,
  projectAdmissionCoordinator,
  resolveAgentCapacityLimit,
  type CapacityEmptinessProof,
} from "../concurrency/concurrency.js";
import { openCapacityAdmissionPass } from "../concurrency/capacity-admission-snapshot.js";
import {
  CLAIM_REFUSAL_DEFER_MS,
  PLANNING_CONTINUATION_ADMISSIONS,
  createPlanningContinuationAccounting,
  planningAdmissionDeferralMs,
  planningAdmissionLatchesWindow,
  type PlanningContinuationAccounting,
  type PlanningContinuationAdmission,
} from "./planning-continuation-accounting.js";

/*
FNXC:WorkflowResolvedColumns 2026-07-31-14:40 (fleet — long-tail fallback arms):
DELIBERATE-LITERAL — the no-resolution fallback for the already-converted guard below.

A named set rather than an inline `=== "<id>"` arm. Behaviour is identical; the census counts an
inline comparison whether or not it sits in a fallback branch (its `traitFallback` hint is advisory
and never changes `kind`), so a correctly-converted guard with an inline legacy arm stays on the
backlog permanently and the number stops distinguishing real debt from documented degraded answers.
*/

const yieldEventLoop = (): Promise<void> => new Promise((resolve) => setImmediateCb(resolve));

/*
FNXC:PlanningContinuationDispatch 2026-10-15-10:06:
The planning-continuation dispatch claim published `running` with `leaseExpiresAt: null`. A null expiry is
exactly the shape `evaluateStrandedContinuationReclaim` classifies as a dead lease (`Number.NaN` → `requeue
reason: "dead-lease"`), so the reclaim sweep requeued the row seconds after it was claimed, and the next
scheduler pass claimed it again: a claim/requeue livelock, measured as 46 `running` rows of which 28 were
dispatch claims right after a clean restart. `triage.ts` already leases the same row kind for
PLANNING_CONTINUATION_LEASE_MS and renews it; the dispatch claim was the one writer that skipped it, which
is why the reaper's existing `lease-active` verdict could never fire for a claim. The width is reused rather
than invented so crash recovery still happens: after the lease passes, the reclaim sweep behaves as before.
*/
export function planningContinuationDispatchLeaseExpiresAt(now = Date.now()): string {
  return new Date(now + PLANNING_CONTINUATION_LEASE_MS).toISOString();
}

/**
 * FNXC:PluginMcpServers 2026-07-23-12:00:
 * FN-8596 keeps cross-root MCP discovery private to its throwaway loader. This
 * exported production seam lets regression tests prove runtime construction
 * cannot reintroduce shared lifecycle registration or state persistence.
 */
export function createDiscoveryPluginLoaderOptions(
  scopedStore: { getPluginStore(): unknown },
): PluginLoaderOptions {
  return {
    pluginStore: scopedStore.getPluginStore() as PluginStore,
    taskStore: scopedStore as TaskStore,
    lifecycleScope: "isolated",
    persistRuntimeState: false,
  };
}

export function createRuntimePluginMcpProviderOptions(input: {
  hostRootDir: string;
  hostLoader: Pick<PluginLoader, "getPluginMcpServers">;
  PluginLoaderClass: new (options: PluginLoaderOptions) => PluginLoader;
}): {
  hostRootDir: string;
  hostLoader: Pick<PluginLoader, "getPluginMcpServers">;
  createScopedLoader: (store: { getPluginStore(): unknown }) => PluginLoader;
} {
  return {
    hostRootDir: input.hostRootDir,
    hostLoader: input.hostLoader,
    createScopedLoader: (scopedStore) => new input.PluginLoaderClass(createDiscoveryPluginLoaderOptions(scopedStore)),
  };
}

export const CLI_AGENT_AWAITING_INPUT_EVENT = "cli-agent-awaiting-input" as const;

export interface PlanningContinuationCandidate {
  item: WorkflowWorkItem;
  task: Task | null | undefined;
}

/**
 * FNXC:WorkflowScheduling 2026-07-21-22:31:
 * A planning continuation is only dispatchable when its live task can still
 * enter plan-review. Soft-deleted and completed cards must be treated as
 * non-dispatchable so their orphaned work items can be cancelled instead of
 * blocking later due rows (FN-8470 tombstone starved FN-8471 plan-review).
 */
/*
FNXC:WorkflowLifecycleColumns 2026-08-02-15:10 (fleet: the planning-continuation drain):
The terminal columns arrive from the caller so renamed workflow completion lanes cancel orphaned planning work instead of starving the FIFO drain.

FNXC:TaskArchiveRemoval 2026-09-04-14:51:
Done is the only built-in completion fallback. Historical `archived` snapshots are identified by `deletedAt` and must not make the removed archive lane a live terminal role again.

FNXC:ForkedProductLine 2026-11-22-02:25 (RUFU-564):
That note stands for the TERMINAL set — the archive lane is still not a completion fallback. What it also
silently deleted was the archive *retention* branch below, which is a different question from dispatchability:
a card resting in the board's archived lane is a retention cutoff for its task-local planner chats. The
legacy id is kept as a union arm because a row moved into a column the workflow no longer declares is still
archived.
*/
/** Legacy archive ids, unioned with the board's resolved archive lane when deciding chat retention. */
const LEGACY_ARCHIVE_LANES: readonly string[] = ["archived"];
/** Task-bound planner sessions are keyed `task-planner:<taskId>`; mirrors the dashboard's `useChat` constant. */
const TASK_PLANNER_CHAT_AGENT_ID_PREFIX = "task-planner:";
export function isPlanningContinuationTaskDispatchable(
  task: Task | null | undefined,
  terminalColumns?: ReadonlySet<string>,
): task is Task {
  if (task == null) return false;
  if (task.paused === true || task.userPaused === true) return false;
  if (task.deletedAt) return false;
  const terminal = terminalColumns ?? LEGACY_TERMINAL_COLUMNS;
  if (terminal.has(task.column)) return false;
  return true;
}

/** The built-in completion id used when workflow metadata is unavailable. */
const LEGACY_TERMINAL_COLUMNS: ReadonlySet<string> = new Set(["done"]);

/** Outcome of resolving one due work item for the planning-continuation drain. */
export type PlanningContinuationResolution =
  | { kind: "actionable"; item: WorkflowWorkItem; task: Task }
  | { kind: "skip"; item: WorkflowWorkItem; reason: "paused" | "awaiting-approval" | "planner-live" }
  | {
      kind: "orphan";
      item: WorkflowWorkItem;
      reason: "task-not-found" | "task-terminal";
    };

/**
 * FNXC:WorkflowScheduling 2026-07-21-22:31:
 * Classify a due work item after a per-item task load. Lookup failures and
 * terminal/missing tasks become orphans (cancel); paused planning items stay
 * held without cancel.
 *
 * FNXC:WorkflowScheduling 2026-08-11-17:30: `waitReason` no longer gates this —
 * see the note at the `isTaskBlockedOnApproval` guard for the strand that gate
 * caused. The remaining guards (terminal, approval, pause, dispatchable) apply
 * to every continuation regardless of why it stopped.
 */
export function resolvePlanningContinuationCandidate(
  item: WorkflowWorkItem,
  task: Task | null | undefined,
  opts?: { taskLookupFailed?: boolean; terminalColumns?: ReadonlySet<string>; plannerLive?: boolean },
): PlanningContinuationResolution {
  if (opts?.taskLookupFailed === true || task == null) {
    return { kind: "orphan", item, reason: "task-not-found" };
  }
  const terminal = opts?.terminalColumns ?? LEGACY_TERMINAL_COLUMNS;
  if (task.deletedAt || terminal.has(task.column)) {
    return { kind: "orphan", item, reason: "task-terminal" };
  }
  /*
  FNXC:WorkflowScheduling 2026-08-11-17:30:
  EVERY due `kind: "task"` continuation is this drain's work, whatever its `waitReason`. This used to
  skip anything but `waitReason: "planning"` as "belonging to a different drain" — but no such drain
  exists. `listDueWorkflowWorkItems` has exactly two callers: this pass, and the self-healing reclaim
  sweep, which deliberately refuses to touch `runnable`/`retrying` rows because they are "the
  dispatcher's own queue" (`workflows/stranded-continuation-reclaim.ts`). So a runnable non-planning
  row was owned by nobody: skipped here every ~2s poll with no state change and no audit row, and
  passed over there by design. Silent, permanent, and invisible — the board simply looks idle.

  Observed on the Fusion board 2026-08-11: eight cards (FN-8901/8902/8953/8955/8956/8958/8987/8988)
  sat runnable for up to 8h while the engine was unpaused with 0 tasks in progress and 4 of 10
  worktrees used. Three carried `waitReason: "capacity"` (written by the capacity-suspend path in
  `workflow-column-boundary-hooks.ts` — the graph correctly parks a card when the board is full, and
  nothing ever resumed it once capacity freed); five carried a NULL reason. The 09:04 reclaim sweep
  had just moved them `held -> runnable`, which HANDED them to this drain and simultaneously put them
  out of the sweep's own reach — so the auto-resume fix made the strand tighter than the wedge it
  repaired.

  Dispatch is node-agnostic (`executor.execute(task)` re-enters the durable graph at the card's own
  node) and admission-gated by `admitPlanningContinuation`, which re-checks the real live-task cap.
  A capacity-parked row therefore resumes only when a slot is genuinely free — accepting it here
  cannot reintroduce the over-cap dispatch the suspend exists to prevent.
  */
  /*
  FNXC:PlanApprovalHold 2026-07-27-19:30 (U7 / R4):
  Dispatching a planning continuation starts a Plan Review run, so a card blocked
  on a pending human approval decision must not be dispatched. The status-only
  hold shape the plan-approval gate writes (`status: "awaiting-approval"`, no
  pause flag) fell straight through the pause check below and was dispatched.

  SKIP, never `orphan`: an orphan is cancelled and terminalized, so an approval
  landing a minute later would find nothing left to resume and would need a second
  repair (FN-8592's sweep) to come back. Skipping leaves the item due and
  claimable, which is what "the operator has not decided yet" actually means.
  */
  if (isTaskBlockedOnApproval(task)) {
    return { kind: "skip", item, reason: "awaiting-approval" };
  }
  if (task.paused === true || task.userPaused === true) {
    return { kind: "skip", item, reason: "paused" };
  }
  /*
  FNXC:PlanningContinuationDispatch 2026-09-06-00:29:
  A runnable row can briefly coexist with the planner that just armed its successor. Defer rather
  than dispatch while planner ownership is live; missing and terminal tasks remain orphans above,
  and operator-owned approval/pause reasons retain priority over this transient process condition.
  */
  if (opts?.plannerLive === true) {
    return { kind: "skip", item, reason: "planner-live" };
  }
  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-01:40 (the partially-threaded conversion named by
  workflow-planning-continuation-terminal-gap-live-e2e.pg.test.ts):
  THREAD THE SET THIS FUNCTION ALREADY RESOLVED. The terminal test at the top of this function uses the
  caller's `terminal`; this delegation then re-tested against `LEGACY_TERMINAL_COLUMNS`, so the conversion
  was whole at the call site and not whole inside it.

  The reachable case is narrow but real: a board that DECLARES `done` as a non-terminal column id. The
  outer check passes (not terminal per the resolved set), then the inner predicate calls it terminal per
  the fallback set and the continuation is skipped as "paused" — a card stalled by a lane name.

  A partially threaded conversion is indistinguishable from a complete one at every call site that looks
  converted, which is why this is worth closing even though the outer check dominates the common case.
  */
  if (!isPlanningContinuationTaskDispatchable(task, terminal)) {
    return { kind: "skip", item, reason: "paused" };
  }
  return { kind: "actionable", item, task };
}

/**
 * FNXC:PlanApprovalHold 2026-07-27-21:30 (U7, PR #2491 review — greptile P1):
 * How long a park-skipped continuation leaves the due window for.
 *
 * The due poll is a FIFO batch (`limit: 20`) and a skipped item stays `runnable`
 * and due, so it re-fills a batch slot on every pass. Before the approval guard
 * an approval-held item was DISPATCHED, so it never accumulated; now that it is
 * correctly skipped, 20 cards parked on approval would starve every newer
 * plan-review continuation until enough humans decided. That is a real
 * consequence of the guard, not a pre-existing one.
 *
 * Deferral, not a state change: the item stays `runnable`, so every "is the graph
 * idle?" predicate that reasons over ACTIVE_WORKFLOW_WORK_ITEM_STATES behaves
 * exactly as before — moving it to `held` would remove it from the due set too,
 * but nothing requeues a `held` planning item, which trades starvation for a
 * permanent strand. `retryAfter` is a pure due-window filter, so the worst case
 * is bounded latency instead.
 *
 * 60s is chosen against HUMAN latency: the park it defers is waiting on a person,
 * who has already taken minutes or hours, so an extra minute after the decision
 * is invisible — while occupancy of the shared batch drops from every poll (~2s)
 * to at most one slot per minute per parked card.
 */
export const PARKED_CONTINUATION_DEFER_MS = 60_000;
export const PLANNER_LIVE_CONTINUATION_DEFER_MS = 15_000;

/**
 * FNXC:PlanApprovalHold 2026-07-27-21:30 (U7, PR #2491 review — greptile P1):
 * Decide whether a skipped due item should be pushed out of the due window.
 *
 * Operator parks (`awaiting-approval`, `paused`) use the caller-controlled human-wait window.
 * `planner-live` uses a short fixed window because it is a normal handoff: `specifyTask` terminalizes
 * the planning row and releases capacity before it removes the task from its planning-owner set.
 * The item stays runnable, so a delayed handoff adds bounded latency and never becomes a new hold.
 *
 * FNXC:WorkflowScheduling 2026-08-11-17:30: `not-planning` was the third skip
 * reason here and is now gone — this drain owns every `kind: "task"` row, so a
 * non-planning continuation is dispatched rather than skipped and has nothing
 * left to defer.
 *
 * Pure and separately exported so the deferral is testable without constructing a
 * runtime, matching why `resolvePlanningContinuationCandidate` is exported.
 */
export function resolveParkedContinuationDeferral(
  resolution: PlanningContinuationResolution,
  nowMs: number,
  deferMs: number = PARKED_CONTINUATION_DEFER_MS,
  /*
  FNXC:EventDrivenDispatch 2026-09-18-00:40:
  FN-519 — `reason` is carried on the returned deferral (additively) so the diagnostic can name
  WHICH gate produced the wait from a fixed set, instead of the operator seeing an unexplained
  delay. It is descriptive only: nothing branches on it, so a new reason cannot change routing.
  */
): { itemId: string; expectedState: WorkflowWorkItemState; retryAfter: string; reason: "awaiting-approval" | "paused" | "planner-live" } | null {
  if (resolution.kind !== "skip") return null;
  if (resolution.reason !== "awaiting-approval" && resolution.reason !== "paused" && resolution.reason !== "planner-live") return null;
  const selectedDeferMs = resolution.reason === "planner-live"
    ? PLANNER_LIVE_CONTINUATION_DEFER_MS
    : deferMs;
  return {
    itemId: resolution.item.id,
    /*
    FNXC:WorkflowWorkItemCas 2026-07-27-22:10 (U7, PR #2491 review — greptile P1):
    The state as the due poll SAW it, carried so the write is a compare-and-set.
    A blind write would reset a claim another node took between the poll and here:
    the store's terminal-state check refuses cancelled/succeeded/failed, but
    `running` is not terminal, so `running -> runnable` would have succeeded and
    let the item be claimed twice. Deferral is a fairness optimization — it must
    never be able to disturb live work to achieve it.
    */
    expectedState: resolution.item.state,
    retryAfter: new Date(nowMs + selectedDeferMs).toISOString(),
    reason: resolution.reason,
  };
}

/*
FNXC:PlanReviewApproval 2026-08-04-00:26:
An operator decision must remove the one-minute human-wait deferral immediately. Clear every
runnable planning continuation for the task, preserve CAS ownership, and wake the drain even when
inspection fails so the normal classifier remains authoritative.
*/
export async function wakeApprovedPlanningContinuations(deps: {
  taskId: string;
  list: (taskId: string) => Promise<WorkflowWorkItem[]>;
  transition: (
    itemId: string,
    state: WorkflowWorkItemState,
    patch: { expectedState: WorkflowWorkItemState; retryAfter: null },
  ) => Promise<unknown>;
  kick: () => void;
  warn: (message: string) => void;
}): Promise<number> {
  let released = 0;
  try {
    const items = await deps.list(deps.taskId);
    for (const item of items) {
      if (item.state !== "runnable" || item.waitReason !== "planning" || !item.retryAfter) continue;
      try {
        await deps.transition(item.id, item.state, { expectedState: item.state, retryAfter: null });
        released += 1;
      } catch (error) {
        deps.warn(`Failed to clear approval deferral for workflow work item ${item.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } catch (error) {
    deps.warn(`Failed to inspect approval-deferred workflow work for ${deps.taskId}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    deps.kick();
  }
  return released;
}

/*
FNXC:EventDrivenDispatch 2026-09-18-00:40:
FN-519 — release a `planner-live` continuation deferral once the planner that CAUSED it is gone.

The Plan Review continuation is legitimately seeded before `specifyTask`'s finally removes the task
from the planning-owner set, so the drain correctly meets `planner-live` and pushes `retryAfter`
out by PLANNER_LIVE_CONTINUATION_DEFER_MS. Nothing lifted that deferral when the planner actually
finished, and a bare wake cannot help because the row has left the due window — that is the single
seconds-scale wait behind "planning finished but the review did not start".

Same shape and same guarantees as `wakeApprovedPlanningContinuations`, which serves the operator's
approval decision; both are kept separate because they answer different causes and the caller in
each case knows which one disappeared. The write is a compare-and-set on the observed state, so it
cannot resurrect a terminal row or steal a `running` claim from another node. Fail-soft: inspection
or CAS failure warns and falls back to the existing deadline, and the consumer is kicked either way
so the normal classifier stays authoritative.
*/
export async function wakePlannerLiveDeferredContinuations(deps: {
  taskId: string;
  list: (taskId: string) => Promise<WorkflowWorkItem[]>;
  transition: (
    itemId: string,
    state: WorkflowWorkItemState,
    patch: { expectedState: WorkflowWorkItemState; retryAfter: null },
  ) => Promise<unknown>;
  kick: () => void;
  warn: (message: string) => void;
}): Promise<number> {
  let released = 0;
  try {
    const items = await deps.list(deps.taskId);
    for (const item of items) {
      // `runnable` only: a `running` row is another owner's live claim, and a terminal row is done.
      if (item.state !== "runnable" || item.waitReason !== "planning" || !item.retryAfter) continue;
      try {
        await deps.transition(item.id, item.state, { expectedState: item.state, retryAfter: null });
        released += 1;
      } catch (error) {
        deps.warn(
          `Failed to clear planner-live deferral for workflow work item ${item.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } catch (error) {
    deps.warn(
      `Failed to inspect planner-live-deferred workflow work for ${deps.taskId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    deps.kick();
  }
  return released;
}

/*
FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
The three drain-sizing constants moved to `workflows/continuation-drain-constants.ts` with their
fairness rationale, and are re-exported here so every existing importer of this module is unchanged.
They moved because `execution/hold-release.ts` must answer truthfully about the FIFO window and cannot
import this file (this file imports the scheduler, which imports hold-release — the import would be a
cycle). Values, names, and relative sizing are untouched.
*/
export {
  DUE_PLANNING_CONTINUATION_BATCH_LIMIT,
  CAPACITY_REFUSAL_DEFER_MS,
  WORKFLOW_CONTINUATION_POLL_MS,
} from "../workflows/continuation-drain-constants.js";
import {
  DUE_PLANNING_CONTINUATION_BATCH_LIMIT,
  CAPACITY_REFUSAL_DEFER_MS,
  WORKFLOW_CONTINUATION_POLL_MS,
} from "../workflows/continuation-drain-constants.js";
/*
FNXC:WorkItemNoProgressBackoff 2026-11-19-01:32 (RUFU-642):
The release bound's own sizing and its task-keyed episode. Both live in leaves because the writer is
in the executor lane and this file is the reader; owning either here would be a cycle (the executor
barrel reaches this file). Re-exported with the drain's other constants so a surface reasoning about
the due window can read the ladder without importing the runtime.
*/
import {
  announceNoProgressReleaseBound,
  clearNoProgressWorkflowWait,
  noProgressTaskProgressToken,
  takeNoProgressReleaseDeferral,
} from "../workflows/no-progress-release-episode.js";
export {
  NO_PROGRESS_RELEASE_DEFER_BASE_MS,
  NO_PROGRESS_RELEASE_DEFER_CEILING_MS,
  noProgressReleaseDeferralMs,
} from "../workflows/continuation-drain-constants.js";
export {
  NO_PROGRESS_RELEASE_ANNOUNCE_WINDOW_MS,
  noProgressWorkflowWaitDepth,
  noteNoProgressWorkflowWait,
  resetNoProgressWorkflowWaitState,
} from "../workflows/no-progress-release-episode.js";
/** A drain is only force-opened after this long without an owning-pass progress mark. */
export const CONTINUATION_DRAIN_STALL_MS = 300_000;

/** Everything the specification-complete reaction touches, injected so the
 *  reaction is exercisable without constructing a runtime. */
export interface SpecificationCompleteReactionDeps {
  taskId: string;
  outcome: PlanningHandoffOutcome;
  getTask: (taskId: string) => Promise<Task | undefined>;
  resolveIr: (taskId: string) => Promise<WorkflowIr>;
  seed: (task: Task, ir: WorkflowIr) => Promise<{ seeded: boolean; reason?: PlanReviewSeedBailReason }>;
  kick: () => void;
  log: (message: string) => void;
  /*
  FNXC:PlanningHandoffAtomicity 2026-08-13-03:49:
  A seed outcome that is neither success nor a legitimate operator park is a broken
  handoff that used to be dropped silently; it must be surfaced loudly because the
  only remaining recovery owner is the FN-8592 self-healing sweep (~10 min later).
  */
  warn: (message: string) => void;
  /** Injectable delay for the bounded transient-failure retry; defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * FNXC:PlanningHandoffOutcome 2026-07-28-10:05 (U7 / R4, R5 — workflow-owned lifecycle):
 * The engine's reaction to a finished specification: arm the graph's pre-release
 * Plan Review run for a card that was actually handed off.
 *
 * WHAT WAS WRONG: this fired on every finished specification, because the seam that
 * announces it fired unconditionally. So a card parked at the manual plan-approval
 * gate — finalize writes `status: "awaiting-approval"` and RETURNS EARLY, before the
 * release move — was logged as "Specified X → todo" and had a Plan Review run armed
 * for a plan the operator had not approved. PR #2491 stopped the seeder from acting
 * on that, defensively, at the seeder. This removes the reason it was ever asked.
 *
 * `released` is the ONLY outcome that licenses arming a run: it is the only one that
 * means the card crossed into the hold column (or was already resting there) and is
 * the graph's now. `parked` belongs to a human, `withheld` belongs to the caller's
 * retry budget — arming a run for either is doing work nobody asked for.
 *
 * The log line reports the real outcome rather than asserting a move that may not
 * have happened; an operator reading "Specified → todo" for a card sitting in the
 * planner column is being told something false about their own board.
 *
 * EXTRACTED from the inline `onSpecifyComplete` callback for the same reason the
 * continuation drain was in PR #2491: the callback is constructed inside
 * `InProcessRuntime`, whose construction attaches to the real project registry, so
 * no test could tell "the reaction respects the outcome" from "the reaction ignores
 * it". A guard that cannot be shown to fail is not a guard.
 */
export async function reactToSpecificationComplete(
  deps: SpecificationCompleteReactionDeps,
): Promise<void> {
  if (deps.outcome !== "released") {
    deps.log(
      `Specification finished for ${deps.taskId} without a handoff (${deps.outcome}) — no plan review armed`,
    );
    return;
  }
  deps.log(`Specified ${deps.taskId} → todo`);
  /*
  FNXC:PlanningHandoffAtomicity 2026-08-13-03:49:
  The seed outcome was previously discarded, so a bailed handoff was invisible: the
  seeder saw the caller's own still-running plan work item as an "active
  continuation", returned {seeded:false}, and the card stranded in the hold column
  until FN-8592 self-healing re-seeded it ~10 minutes later. The seed is now atomic
  (it retires the named predecessor in the same transaction), so a bail here is a
  genuine anomaly. Consume the result: retry a bounded number of times to absorb a
  transient store error or a racing writer, then warn loudly — self-healing remains
  the durable backstop, never the primary handoff.

  FNXC:PlanningHandoffAtomicity 2026-08-13-04:20:
  The task and IR are re-fetched at the TOP OF EVERY ATTEMPT (review finding: a
  single pre-loop snapshot let an operator pause or a replan landing during the
  retry delays be ignored, arming Plan Review for a plan the operator had just
  parked or superseded). The seeder re-applies the pause/approval guards from the
  task object it is given, so a fresh snapshot per attempt is what makes those
  guards current. A needs-replan status means the plan this handoff belongs to is
  already superseded — quiet exit, the replan loop owns the card now.
  QUIET_PARK_REASONS is typed against the seeder's exported reason union so a
  renamed or added reason is a compile error here, not a silent misroute into the
  retry/warn path.
  */
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const QUIET_PARK_REASONS: ReadonlySet<PlanReviewSeedBailReason> = new Set<PlanReviewSeedBailReason>([
    "no-pre-release-plan-review",
    "awaiting-approval",
    "paused",
    "plan-review-passed",
    "retry-owned",
  ]);
  const RETRY_DELAYS_MS = [1_000, 5_000];
  for (let attempt = 0; ; attempt++) {
    let failure: string | null = null;
    try {
      const live = await deps.getTask(deps.taskId);
      if (!live || live.paused || live.userPaused) return;
      if (live.status === "needs-replan") {
        deps.log(`Plan Review handoff for ${deps.taskId} not armed (needs-replan)`);
        return;
      }
      const ir = await deps.resolveIr(live.id);
      const result = await deps.seed(live, ir);
      if (result.seeded) {
        deps.kick();
        return;
      }
      if (result.reason && QUIET_PARK_REASONS.has(result.reason)) {
        deps.log(`Plan Review handoff for ${deps.taskId} not armed (${result.reason})`);
        return;
      }
      failure = result.reason ?? "not-seeded";
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (attempt >= RETRY_DELAYS_MS.length) {
      deps.warn(
        `Plan Review handoff for ${deps.taskId} failed after ${attempt + 1} attempts (${failure}) — stranded-continuation self-healing will recover it`,
      );
      return;
    }
    deps.warn(`Plan Review handoff for ${deps.taskId} did not seed (${failure}) — retrying`);
    await sleep(RETRY_DELAYS_MS[attempt]);
  }
}

/** Everything the drain pass touches, injected so the pass is exercisable without
 *  constructing a runtime (which would attach to the real project registry). */
export interface DuePlanningContinuationDrainDeps {
  listDue: () => Promise<WorkflowWorkItem[]>;
  getTask: (taskId: string) => Promise<Task | undefined>;
  /** The task's own terminal columns; omitted callers use the built-in Done fallback. */
  resolveTerminalColumns?: (taskId: string) => Promise<ReadonlySet<string>>;
  /** True only for planning ownership; execution admission remains the dispatcher's responsibility. */
  isPlannerLive?: (taskId: string) => boolean;
  cancelOrphan: (
    item: WorkflowWorkItem,
    reason: "task-not-found" | "task-terminal",
  ) => Promise<void>;
  defer: (
    deferral: { itemId: string; expectedState: WorkflowWorkItemState; retryAfter: string },
  ) => Promise<void>;
  /** `item` is passed only so the caller's failure log can keep naming the work
   *  item verbatim; the extraction is otherwise a byte-for-byte body move. */
  /** Return the arm that decided this row's fate. `false` is accepted for backward
   *  compatibility and means `deferred-capacity`; `true` means `dispatched`.
   *
   * FNXC:PlanningContinuationDispatch 2026-11-16-16:05 (RUFU-1069):
   * A capacity refusal latches the pass: every later row in this window is refused by the SAME cap,
   * so the pass stamps them all without re-snapshotting. Every OTHER non-dispatch arm belongs to one
   * row only, so it stamps that row and keeps going — latching on a per-row reason would delay a
   * whole window over one card's lost CAS. */
  dispatch: (
    task: Task,
    item: WorkflowWorkItem,
  ) => PlanningContinuationAdmission | boolean | void | Promise<PlanningContinuationAdmission | boolean | void>;
  nowMs: () => number;
  warn: (message: string) => void;
  /** Per-pass outcome counters and the stalled-window record. Optional so a hand-built
   *  drain stays exercisable; omitted means the pass still bounds rows but records nothing. */
  accounting?: PlanningContinuationAccounting;
  /** The `limit` the due read used, so the account can state whether the window was truncated. */
  windowLimit?: number;
}

/** Map the drain's own skip classification onto the shared outcome vocabulary. */
function planningSkipOutcome(
  reason: "paused" | "awaiting-approval" | "planner-live",
): PlanningContinuationAdmission {
  if (reason === "paused") return "skipped-paused";
  if (reason === "awaiting-approval") return "skipped-approval-required";
  return "deferred-planner-live";
}

/**
 * Read a dispatcher's answer as the shared vocabulary.
 *
 * FNXC:PlanningContinuationDispatch 2026-11-16-16:05 (RUFU-1069):
 * `boolean` and `undefined` are accepted so a hand-built drain (every existing test fake) keeps
 * working without reinterpretation: `false` was always the capacity arm, and `true`/omitted always
 * meant "handled, nothing to stamp", which is what `dispatched` means here. An unrecognisable answer
 * becomes `errored` rather than `dispatched` on purpose - defaulting an unknown arm to "dispatched"
 * is exactly the lie this card removes, and `errored` is bounded, so a mis-wired fake cannot spin.
 */
function normalisePlanningDispatchOutcome(
  answer: PlanningContinuationAdmission | boolean | void | null | undefined,
): PlanningContinuationAdmission {
  if (answer === false) return "deferred-capacity";
  if (answer === true || answer === undefined || answer === null) return "dispatched";
  if (typeof answer === "string" && (PLANNING_CONTINUATION_ADMISSIONS as readonly string[]).includes(answer)) {
    return answer as PlanningContinuationAdmission;
  }
  return "errored";
}

/**
 * FNXC:WorkflowScheduling 2026-07-21-12:20:
 * A single runtime drain owns selection at a time. Concurrent wakeups collapse
 * behind the caller's guard and the recurring processor supplies the next pass.
 *
 * FNXC:WorkflowScheduling 2026-07-21-22:31:
 * Per-item task loads must not abort the pass. getTask throws for soft-deleted
 * rows without an archive snapshot; one orphan earlier in created_at FIFO used
 * to prevent every later planning continuation from dispatching (FN-8470 -> FN-8471).
 * Cancel orphaned work items so they leave the due set and free the batch window.
 *
 * FNXC:PlanApprovalHold 2026-07-27-22:10 (U7, PR #2491 review - CodeRabbit):
 * EXTRACTED verbatim from `InProcessRuntime.drainWorkflowContinuations` with no
 * behavior change, because the deferral wiring was unprovable where it lived: the
 * method is private on a class whose construction attaches to the real project
 * registry, so no test could tell "the drain applies the deferral" from "the drain
 * ignores it". The re-entry guard and `status === "active"` check stay with the
 * caller - those are runtime lifecycle, not pass logic.
 *
 * FNXC:PlanningContinuationDispatch 2026-11-16-16:05 (RUFU-1069):
 * The pass is now honest about every due row it examines, which changed it in two structural ways:
 *
 * 1. EVERY non-dispatch arm of `dispatch` bounds its own row, not only the capacity arm. Four arms
 *    previously answered "handled" while writing nothing, so a boosted card at rank 1 of the window
 *    could be examined every pass forever: measured on the live board, five operator-boosted cards
 *    sat `state=runnable, retryAfter=NULL, lease_owner=NULL` for six minutes while eight unboosted
 *    cards behind them were claimed. `planningAdmissionDeferralMs` is the single rule table, so an
 *    arm cannot exist without a bound.
 * 2. The whole item body sits inside a per-item guard. `deps.dispatch` was awaited with no catch and
 *    `ProjectAdmissionCoordinator.admitNext` RETHROWS a `start()` rejection, so one throwing row
 *    (the planning-lifecycle advisory-lock grant timeout is the known candidate, RUFU-708/RUFU-550)
 *    aborted the pass and rows 2..N were never examined at all. A throw now bounds that one row as
 *    `errored` and the loop continues.
 *
 * Only a capacity refusal latches the pass. A per-row refusal must not, or one card's lost CAS would
 * delay every other card in the window by a full rotation horizon.
 */
export async function drainDuePlanningContinuations(
  deps: DuePlanningContinuationDrainDeps,
): Promise<void> {
  const items = await deps.listDue();
  const windowLimit = deps.windowLimit ?? items.length;
  const horizons = {
    capacityMs: CAPACITY_REFUSAL_DEFER_MS,
    plannerLiveMs: PLANNER_LIVE_CONTINUATION_DEFER_MS,
    parkedMs: PARKED_CONTINUATION_DEFER_MS,
  };
  const observe = async (item: WorkflowWorkItem, outcome: PlanningContinuationAdmission): Promise<void> => {
    // Accounting sits beside a lifecycle pass: a refused record is a lost record and must never cost
    // a dispatch. The sink-internal bounds do the real work; this is the outer net.
    await deps.accounting?.observe(item.id, item.taskId, outcome).catch(() => undefined);
  };
  /** Arm one row's next chance. `expectedState` is the state the row had when it was listed, so a
   *  row another lane already moved is left alone rather than re-stamped. */
  const armRow = async (item: WorkflowWorkItem, horizonMs: number): Promise<void> => {
    await deps.defer({
      itemId: item.id,
      expectedState: item.state,
      retryAfter: new Date(deps.nowMs() + horizonMs).toISOString(),
    });
  };
  /*
  FNXC:ContinuationDrainFairness 2026-11-02-19:57 (RUFU-862):
  After one global-capacity refusal, every later row in this window is refused by the SAME cap, so
  `break` wrote a stamp for exactly one row and left the other W-1 examined rows due with a NULL
  `retryAfter`. The rotation math in `CAPACITY_REFUSAL_DEFER_MS` assumes a pass vacates the whole
  window; this makes that true. No dispatch happens after a refusal, so the stop's original guarantee
  - a genuine global refusal stays true for every later FIFO item in the pass - is unchanged; only the
  bookkeeping for those later items is added. Accepted cost: a refusal that was NOT global stamps rows
  it should not have, delaying them by one horizon; the reservation-release wake covers that case.

  FNXC:PlanningContinuationDispatch 2026-11-16-16:05 (RUFU-1069):
  The latch is now scoped to the one outcome that earns it. RUFU-862's accepted cost ("a refusal that
  was NOT global stamps rows it should not have") was paid for a case that is tellable apart once the
  answer is discriminated, so a non-capacity refusal no longer latches the window at all.
  */
  let capacityRefusedInPass = false;
  for (const item of items) {
    try {
      let task: Task | undefined;
      let taskLookupFailed = false;
      try {
        task = await deps.getTask(item.taskId);
      } catch (error) {
        taskLookupFailed = true;
        deps.warn(
          `Workflow continuation ${item.id}: getTask(${item.taskId}) failed - treating as orphan: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      const terminalColumns = taskLookupFailed
        ? undefined
        : await deps.resolveTerminalColumns?.(item.taskId).catch(() => undefined);
      const resolved = resolvePlanningContinuationCandidate(item, task, {
        taskLookupFailed,
        terminalColumns,
        plannerLive: deps.isPlannerLive?.(item.taskId) === true,
      });
      if (resolved.kind === "orphan") {
        await deps.cancelOrphan(resolved.item, resolved.reason);
        await observe(resolved.item, "skipped-orphan");
        continue;
      }
      // FNXC:PlanApprovalHold 2026-07-27-21:30 (U7, PR #2491 review - greptile P1):
      // push an operator-parked item out of the FIFO due window so it cannot starve
      // newer actionable continuations while a human decides.
      const deferral = resolveParkedContinuationDeferral(resolved, deps.nowMs());
      if (deferral) await deps.defer(deferral);
      if (resolved.kind !== "actionable") {
        // The deferral above already armed this row; counting it must not also stamp it, which is why
        // the rule table answers `null` for the skip arms.
        await observe(resolved.item, planningSkipOutcome(resolved.reason));
        continue;
      }
      if (capacityRefusedInPass) {
        // Refused by the cap this pass already proved full: stamp it, never dispatch it.
        await armRow(resolved.item, CAPACITY_REFUSAL_DEFER_MS);
        await observe(resolved.item, "deferred-capacity");
        continue;
      }
      const answer = normalisePlanningDispatchOutcome(await deps.dispatch(resolved.task, resolved.item));
      await observe(resolved.item, answer);
      if (answer === "dispatched") continue;
      /*
      FNXC:ContinuationDrainFairness 2026-10-29-10:55 (RUFU-812):
      A capacity refusal used to stop the pass and write nothing, so the refused row stayed
      `runnable` with a NULL `retryAfter` and a NULL lease. That is the exact durable signature
      measured on the live board: 156 due continuations, 0 with a `retryAfter`, 95 of them
      `plan-review`, oldest 81 days. The due poll reads `limit 20` ordered by task queue rank, so
      the refused head was re-listed and re-refused on every pass forever and rows 21..156 were
      never read at all - no card could reach Plan Review, which is how a card with a valid
      `approved_plan_fingerprint` ends up with zero `workflow_step_results` rows.
      Stamping the refused row is the same FIFO protection the operator-parked deferral above
      already uses; the batch-limit comment says the starvation is a property of the bound, and a
      refusal was the one examined-but-not-moved case that never got the stamp.

      FNXC:ContinuationDrainFairness 2026-11-02-19:57 (RUFU-862):
      "The stop itself is kept" was correct about DISPATCHING and wrong about STAMPING: stopping
      outright also stopped the stamp for the remaining W-1 rows the same cap had just refused, which
      is why the live board still showed 256 of 274 due rows with a NULL `retryAfter` four days after
      this shipped. The refusal now latches the pass instead of ending it.

      FNXC:PlanningContinuationDispatch 2026-11-16-16:05 (RUFU-1069):
      Generalised from the capacity arm to every non-dispatch arm, which is what makes the operator's
      observation impossible: an examined row cannot leave a pass both due and silent.
      */
      const horizonMs = planningAdmissionDeferralMs(answer, horizons) ?? CLAIM_REFUSAL_DEFER_MS;
      await armRow(resolved.item, horizonMs);
      if (planningAdmissionLatchesWindow(answer)) capacityRefusedInPass = true;
    } catch (error) {
      /*
      FNXC:PlanningContinuationDispatch 2026-11-16-16:05 (RUFU-1069):
      The per-item guard. A throw here is the same class of transient condition as a refused claim -
      the measured candidate is the planning-lifecycle advisory-lock grant timeout - so it gets the
      same short bound and the loop keeps its remaining rows. Bounded rather than skipped outright:
      an unbounded row re-enters the 20-wide window every `WORKFLOW_CONTINUATION_POLL_MS` and
      re-starves the tail, which is the RUFU-812 mechanism. If arming itself fails there is nothing
      left to do but say so; the row stays due and the next pass re-examines it.
      */
      deps.warn(
        `Workflow continuation ${item.id}: planning admission raised - bounding this row and continuing: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      try {
        await armRow(item, CLAIM_REFUSAL_DEFER_MS);
      } catch (armError) {
        deps.warn(
          `Workflow continuation ${item.id}: could not arm a deferral after a failed admission: ${
            armError instanceof Error ? armError.message : String(armError)
          }`,
        );
      }
      await observe(item, "errored");
    }
  }
  if (deps.accounting) {
    await deps.accounting.finish({
      limit: windowLimit,
      dueSetTruncated: items.length >= windowLimit,
      windowHeadTaskId: items[0]?.taskId ?? null,
      windowHeadItemId: items[0]?.id ?? null,
    }).catch(() => undefined);
  }
}

const planningContinuationRuns = new Set<string>();
const planningContinuationCapacityReasons = new Map<string, string>();

export const FILE_SCOPE_CONTINUATION_WAIT_PREFIX = "file-scope:";

function fileScopeContinuationWaitReason(blockerId: string): string {
  return `${FILE_SCOPE_CONTINUATION_WAIT_PREFIX}${blockerId}`;
}

/*
FNXC:WorkItemNoProgressBackoff 2026-11-19-01:32 (RUFU-642):
The release arm's unconditional `retryAfter: null` was the metronome. A graph run that suspends returns here,
this CAS puts the row back to `runnable` due NOW, the 2 s poll claims it again, and the card repeats forever.
Measured on the skeny board: the pair totals 16 239 claims and 16 159 releases, every one of them at
`attempt` 0, and its single biggest producer (SKEN-007, a `kind: "task"` continuation at node `parse`) carried
16 154 of those claims over ~40 h with a 1 066-row peak hour. Nothing was wrong with the card and nothing
was wrong with the wait - only the CADENCE was unbounded, and no notice bound could reach it because
the release happens whether or not the notice fired (that card wrote 449 notices against ~32 300
transition rows).

So the release now asks one question of the task-keyed episode, on the SAME CAS it already performs:
for the first occurrence of a wait identity, `deferMs` is 0 and every field below is byte-identical
to what this function has always written, including the immediate `kick()`. For a REPEATED identical
no-progress cycle the same CAS carries a bounded, growing `retryAfter` instead of null, which keeps
the row `runnable`, board-visible, unleased, and self-resuming through the due gate it already
consults. The union grows a `runnable-deferred` arm so the dispatcher's existing `=== "runnable"`
gate suppresses the immediate re-drain with no change to the dispatcher and no await added before
`execute()`.

What this deliberately does NOT touch: `attempt` (a capacity wait is not the card's failure and a
bumped attempt would read as one), `deferredSince` (RUFU-299's episode anchor, whose only column
writers are the stranded-continuation reclaim stamp/clear arms in `self-healing.ts` - stamping it here
would mint a second owner and make that classifier's `deferred-repeating` window reachable),
`waitReason`/`blockedReason` (no new vocabulary - the tag the suspend already wrote survives,
which is how `runnable` + `capacity` + a future `retryAfter` is exactly the row RUFU-642 forensics
found, now costing 20 rows/hour instead of the measured 1 066-row peak hour), and the state itself (never
`held`, so no card is parked out of the drain's view).
*/

/*
FNXC:PlanningContinuationDispatch 2026-09-09-22:33:
Outer file-scope admission can return before the graph consumes the drain's running claim. Settlement
must relinquish only that exact owner: retain a durable held wait while the blocker is current, or make
the row due immediately when completion already won the race. This prevents a fabricated dead lease
without allowing an old dispatch callback to overwrite a successor or terminal graph transition.
*/
export async function settlePlanningContinuationDispatch(input: {
  store: TaskStore;
  taskId: string;
  itemId: string;
  leaseOwner: string;
  kick?: () => void;
  /** Injectable clock so the ladder's arithmetic is testable without waiting on it. */
  now?: () => number;
}): Promise<"waiting" | "runnable" | "runnable-deferred" | "unchanged"> {
  if (typeof input.store.transitionWorkflowWorkItem !== "function") {
    clearNoProgressWorkflowWait(input.taskId);
    return "unchanged";
  }
  const task = await input.store.getTask(input.taskId).catch(() => null);
  if (!task || task.deletedAt) {
    clearNoProgressWorkflowWait(input.taskId);
    return "unchanged";
  }
  const blockerId = task.overlapBlockedBy?.trim();
  const dependencyId = task.blockedBy?.trim();
  const waitingReason = task.status === "queued"
    ? blockerId
      ? fileScopeContinuationWaitReason(blockerId)
      : dependencyId
        ? `dependency:${dependencyId}`
        : null
    : null;
  const waiting = waitingReason !== null;
  /*
  FNXC:WorkItemNoProgressBackoff 2026-11-19-01:32 (RUFU-642):
  Read AFTER the admission decision, so a card that is legitimately `waiting` never consumes a rung:
  a file-scope or dependency wait is a `held` park with its own resolving owner
  (`releaseFileScopeWaitingContinuations` for the file-scope arm), and it gets its row back the moment
  the blocker clears. It is therefore a resolving arm and the ladder is dropped rather than advanced.

  FNXC:WorkItemNoProgressBackoff 2026-11-23-00:20 (RUFU-642):
  An earlier cut of this note credited a "dependency-recovery sweep" with the dependency arm. No such seam
  exists: `releaseFileScopeWaitingContinuations` is the only continuation-wait release seam in the repo, so a
  `dependency:<taskId>` park is re-driven only through the card-level `dependency` phase in
  `execution/hold-release.ts`. That asymmetry predates this card and is deliberately not widened here; it is
  recorded in `docs/architecture.md` next to the release-owner map so the two stay together.
  */
  if (waiting) clearNoProgressWorkflowWait(input.taskId);
  const deferral = waiting
    ? null
    : takeNoProgressReleaseDeferral(input.taskId, noProgressTaskProgressToken(task), input.now?.() ?? Date.now());
  const targetState: WorkflowWorkItemState = waiting ? "held" : "runnable";
  const retryAfter = deferral && deferral.deferMs > 0
    ? new Date((input.now?.() ?? Date.now()) + deferral.deferMs).toISOString()
    : null;
  const transitioned = await input.store.transitionWorkflowWorkItem(input.itemId, targetState, {
    expectedState: "running",
    expectedLeaseOwner: input.leaseOwner,
    leaseOwner: null,
    leaseExpiresAt: null,
    retryAfter,
    lastError: null,
    blockedReason: waitingReason,
  }).catch(() => null);
  if (!transitioned
    || transitioned.state !== targetState
    || transitioned.leaseOwner !== null
    || (waiting && transitioned.blockedReason !== waitingReason)) {
    // Superseded by a successor claim or a terminal graph transition: the next dispatch owns the wait.
    clearNoProgressWorkflowWait(input.taskId);
    return "unchanged";
  }
  if (deferral?.firstDeferral) announceNoProgressReleaseBound(input.store, input.taskId, deferral);
  if (retryAfter !== null) return "runnable-deferred";
  if (!waiting) input.kick?.();
  return waiting ? "waiting" : "runnable";
}

/** Release only explicit file-scope waits whose task-level blocker clear has already committed. */
export async function releaseFileScopeWaitingContinuations(
  store: TaskStore,
  releases: readonly OverlapBlockerRelease[],
): Promise<string[]> {
  if (typeof store.listWorkflowWorkItemsForTask !== "function"
    || typeof store.transitionWorkflowWorkItem !== "function") return [];
  const released: string[] = [];
  for (const release of releases) {
    const task = await store.getTask(release.taskId).catch(() => null);
    if (!task || task.deletedAt || task.overlapBlockedBy != null || task.blockedBy != null) continue;
    const items = await store.listWorkflowWorkItemsForTask(release.taskId, { kinds: ["task"] }).catch(() => []);
    for (const item of items) {
      if (item.state !== "held"
        || item.leaseOwner !== null
        || item.blockedReason !== fileScopeContinuationWaitReason(release.blockerId)) continue;
      const transitioned = await store.transitionWorkflowWorkItem(item.id, "runnable", {
        expectedState: "held",
        expectedLeaseOwner: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        retryAfter: null,
        lastError: null,
        blockedReason: null,
      }).catch(() => null);
      if (transitioned?.state === "runnable" && transitioned.leaseOwner === null) released.push(item.id);
    }
  }
  return released;
}

/*
FNXC:HumanMergeApproval 2026-09-17-22:32:
FN-514 P0 remediation — the RELEASE owner for a parked delivery hold.

The graph barrier parks a `held` continuation when a card is waiting for an operator, and the
continuation drain only claims `runnable`/`retrying` rows. Without this pass NOTHING re-drives that
row, so an operator's « Merger », « Créer PR » or « Refuser » would be persisted and then never
executed — which is exactly the shape of the defect review found for rejections.

The release is fenced on the decision identity the hold recorded: identical means nothing moved
since the card parked (leave it held, or a 2-second poll would re-dispatch forever), different means
the operator acted, a receipt landed, or the lock changed, and the graph must look again. It is
therefore both the wake-up after a decision AND the crash-recovery for a decision whose wake-up was
lost, with no separate scheduler.

It never decides anything: the barrier re-evaluates the durable state and may simply park again.
*/
export async function releaseHumanMergeApprovalHolds(
  store: TaskStore,
  options: { limit?: number } = {},
): Promise<string[]> {
  if (typeof store.listDueWorkflowWorkItems !== "function"
    || typeof store.transitionWorkflowWorkItem !== "function") return [];
  const items = await store.listDueWorkflowWorkItems({
    kinds: ["task"],
    states: ["held"],
    limit: options.limit ?? 200,
  }).catch(() => []);
  const released: string[] = [];
  for (const item of items) {
    if (item.leaseOwner !== null || !isHumanMergeAdmissionHold(item.blockedReason ?? undefined)) continue;
    const task = await store.getTask(item.taskId).catch(() => null);
    /* A deleted or operator-paused card keeps its hold: recovery is not a way around a human stop. */
    if (!task || task.deletedAt || task.paused === true) continue;
    if (readHumanMergeHoldSignature(item.blockedReason ?? undefined) === describeHumanMergeHoldSignature(task)) continue;
    const transitioned = await store.transitionWorkflowWorkItem(item.id, "runnable", {
      expectedState: "held",
      expectedLeaseOwner: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      retryAfter: null,
      lastError: null,
      blockedReason: null,
    }).catch(() => null);
    if (transitioned?.state === "runnable" && transitioned.leaseOwner === null) released.push(item.id);
  }
  return released;
}

/*
FNXC:PlanningContinuationDispatch 2026-10-09-15:32 (RUFU-330):
`export` restored. The note at the bottom of this file states the contract explicitly —
"`dispatchPlanningContinuationIfCurrent` / `settlePlanningContinuationDispatch` /
`releaseFileScopeWaitingContinuations` are exported standalone utilities" — and its two siblings are
still exported (`:674`, `:715`), so the missing keyword was lost in a merge resolution and quietly
turned `planning-continuation-renamed-lane-dispatch.test.ts` into `TypeError: ... is not a function`
for both of its cases. Behaviour is untouched: this only re-opens the documented admission seam.
*/
export async function dispatchPlanningContinuationIfCurrent(input: {
  store: TaskStore;
  task: Task;
  item: WorkflowWorkItem;
  isPlannerLive?: (taskId: string) => boolean;
  dispatch: () => void;
}): Promise<PlanningContinuationAdmission> {
  /*
  FNXC:PlanningContinuationDispatch 2026-11-16-16:20 (RUFU-1069):
  This seam used to answer a bare `boolean`, and its `false` covered five genuinely different facts -
  a planner is live, the card is not planable, the card waits on a human, the row moved underneath,
  the running claim went to someone else. Callers could only log one sentence about all five, and
  `admitPlanningContinuation`'s already-active branch DISCARDED the value entirely, so a refused
  hand-off was reported to the drain as "handled". Each arm now names itself, which is what lets the
  drain arm the right horizon and the window account count the right reason.
  */
  const validateAndDispatch = async (): Promise<PlanningContinuationAdmission> => {
    if (input.isPlannerLive?.(input.task.id) === true) return "deferred-planner-live";
    const currentTask = typeof input.store.getTask === "function"
      ? await input.store.getTask(input.task.id).catch(() => undefined)
      : input.task;
    /*
    FNXC:WorkflowLifecycleColumns 2026-09-14-23:02:
    This predicate ran against the built-in "done" fallback while the sibling classify site takes
    the caller's resolved terminal set — the partial-threading shape the inert-flag-seams guard
    exists to catch: a board declaring a non-`done` complete lane would let the outer guards pass
    and this inner check call the continuation terminal anyway. Resolve the task's own workflow
    columns, mirroring the drain pass's `resolveTerminalColumns` caller (complete lane ∪ built-in
    "done"); an unresolvable workflow yields the same {done} set as the legacy fallback.
    */
    const terminalLifecycle = await resolveTaskLifecycleColumns(input.store, input.task.id);
    const terminalColumns = new Set([terminalLifecycle?.complete ?? "done", "done"]);
    if (!isPlanningContinuationTaskDispatchable(currentTask, terminalColumns)) return "refused-not-planable";
    if (isTaskBlockedOnApproval(currentTask)) return "skipped-approval-required";
    const currentItem = typeof input.store.getWorkflowWorkItem === "function"
      ? await input.store.getWorkflowWorkItem(input.item.id).catch(() => null)
      : input.item;
    if (!currentItem
      || currentItem.id !== input.item.id
      || currentItem.taskId !== input.item.taskId
      || currentItem.runId !== input.item.runId
      || currentItem.nodeId !== input.item.nodeId
      || currentItem.nodeInstanceId !== input.item.nodeInstanceId
      || currentItem.kind !== input.item.kind
      || currentItem.state !== input.item.state
      || currentItem.attempt !== input.item.attempt
      || currentItem.retryAfter !== input.item.retryAfter
      || currentItem.leaseOwner !== input.item.leaseOwner
      || currentItem.leaseExpiresAt !== input.item.leaseExpiresAt) return "refused-superseded";
    /*
    FNXC:PlanningContinuationDispatch 2026-09-06-01:58:
    Validation under the planning lock is insufficient by itself: a planner that was awaiting setup
    can acquire the lock after dispatch starts and otherwise replace this row. Publish the winner as
    a durable running claim before launching the graph. The state-and-owner CAS makes another drain
    or planner an ordinary loser, while the executor consumes this same running continuation.
    */
    const transition = (input.store as Partial<TaskStore>).transitionWorkflowWorkItem;
    if (typeof transition === "function") {
      const leaseOwner = planningContinuationDispatchLeaseOwner(currentItem);
      const claimed = await input.store.transitionWorkflowWorkItem(currentItem.id, "running", {
        expectedState: currentItem.state,
        expectedLeaseOwner: currentItem.leaseOwner,
        leaseOwner,
        leaseExpiresAt: planningContinuationDispatchLeaseExpiresAt(),
        lastError: null,
        blockedReason: null,
      });
      /*
      FNXC:PlanningContinuationDispatch 2026-11-16-16:20 (RUFU-1069):
      `transitionWorkflowWorkItem` is typed non-null but is reached through a duck-typed partial
      store, so a nullish answer was a live shape: it threw a TypeError out of `isPlanningContinuation
      DispatchClaim`, which - because `admitNext` rethrows a `start()` rejection - aborted the entire
      drain pass and left every row behind this one unexamined. A store that answers nothing is now
      an ordinary lost claim: bounded, counted, and the pass keeps going.
      */
      if (!claimed || !isPlanningContinuationDispatchClaim(claimed) || claimed.leaseOwner !== leaseOwner) {
        return "refused-claim";
      }
    }
    input.dispatch();
    return "dispatched";
  };
  const lifecycleLock = (input.store as Partial<TaskStore>).withPlanningLifecycleLock;
  return typeof lifecycleLock === "function"
    ? await input.store.withPlanningLifecycleLock(input.task.id, validateAndDispatch, { holderLabel: "planning" })
    : await validateAndDispatch();
}

export async function admitPlanningContinuation(input: {
  store: TaskStore;
  projectId: string;
  task: Task;
  item: WorkflowWorkItem;
  isPlannerLive?: (taskId: string) => boolean;
  dispatch: () => Promise<void>;
  onDispatchSettled?: () => void;
  /*
  FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
  Same resolver contract as TriageProcessorOptions: only source "node" switches the fence to the
  per-engine numerator. Absent / undefined / throwing resolver = the RUFU-1440 durable path.
  */
  resolveNodePlanningCap?: () => Promise<NodePlanningCapResolution | undefined>;
}): Promise<PlanningContinuationAdmission> {
  const runKey = `${input.projectId}:${input.task.id}`;
  /*
  FNXC:PlanningContinuationDispatch 2026-11-16-16:20 (RUFU-1069):
  A task owns one top-level slot regardless of how many durable continuation rows point at it, so a
  duplicate due row must not attach a second releaser to one task-keyed reservation. But "already
  handled" was a lie that cost the operator their board: a row in the DUE set is by definition
  unleased, so a run key held against a due row means `planningContinuationRuns` kept an entry after
  its run ended. Returning `true` there wrote nothing, so the row was re-listed and re-declined every
  `WORKFLOW_CONTINUATION_POLL_MS` with no durable trace. It is now its own named outcome with its own
  bound, which doubles as the diagnostic: this arm firing on a DUE row is proof of a bookkeeping leak,
  and no wait for capacity explains it.
  */
  if (planningContinuationRuns.has(runKey)) return "deferred-in-flight-leak";
  const settings = await input.store.getSettings();
  /*
  FNXC:ExternalBlock 2026-10-19-20:28 (RUFU-374):
  One proof for this admission evaluation, shared by the project-wide snapshot and the same-task
  check below. `input.projectId` is this project's rootDir (the caller passes
  `this.taskStore.getRootDir()`), which is what the registry needs to resolve the base ref; without
  a resolvable root the prover answers `unknown` and every blocked card keeps holding, which is the
  fail-closed direction.
  */
  const capacityEmptinessProof: CapacityEmptinessProof = { rootDir: input.projectId, settings };
  let selected = false;
  let duplicateHandled = false;
  const loadClaimSnapshot = async (): Promise<{ count: number; ids: string[] }> => {
    /*
    FNXC:WorkflowContinuationCapacity 2026-09-01-14:49:
    A direct continuation consumes provider capacity but never claims a new worktree slot: it either
    resumes a task whose retained checkout is already counted by the holder predicate or enters a
    checkout-free plan-lane node. Full rows preserve pending workflow-step leases for the agent gate.
    */
        /*
    FNXC:BoardReadExcludeLog 2026-10-12-21:19 (RUFU-615 tranche 6): a V8 sampling heap profile of the live dashboard
    attributed 1,187 MiB of one 10-minute window to `listTasksImpl -> rowToTask -> fromJson` - the whole-project
    list hydrated per pass, where `project.tasks.log` averages 56 KB per card (146 MiB stored). This consumer
    keys on ids/claim ids only and has zero `task.log` reads, so `excludeLog` removes the decode without
    changing which rows or fields it can observe; the shared loader already falls back to `timing_total_ms` +
    `log_recent` for the log-derived signals.
    */
    const tasks = await input.store.listTasks({ slim: false, includeArchived: false, excludeLog: true });
    /*
    FNXC:CapacityAdmissionSnapshot 2026-10-25-20:41 (RUFU-627 Step 3):
    This snapshot is re-read inside the serialized coordinator drain, so it opens its OWN pass per
    invocation — shared across invocations it must not be, precisely because the drain re-reads to see a
    selection write committed since the dispatch attempt (RUFU-073). Within one invocation the fan-out
    now resolves each card's workflow identity at most once instead of once per row per call.
    */
    const admissionPass = await openCapacityAdmissionPass(input.store, tasks);
    const ids = (await admissionPass.runningAgentTaskIds(tasks, capacityEmptinessProof)).agentTaskIds;
    return { count: ids.length, ids };
  };
  // Resuming another node of an already-live task is a same-slot handoff, not a
  // new admission. Check only this fully hydrated task here; the project-wide
  // snapshot belongs inside the serialized coordinator drain below.
  const taskAlreadyActive = (await (await openCapacityAdmissionPass(input.store, [input.task]))
    .runningAgentTaskIds([input.task], capacityEmptinessProof))
    .agentTaskIds
    .includes(input.task.id);
  if (taskAlreadyActive) {
    /*
    FNXC:PlanningContinuationDispatch 2026-11-16-16:20 (RUFU-1069):
    The discarded-result bug. This branch called the same-slot hand-off, threw its answer away, and
    returned "handled" unconditionally - so a hand-off that was refused (a planner armed itself a
    moment ago, the card is not planable, the claim went elsewhere) reached the drain looking exactly
    like a hand-off that ran. The answer is now the return value.
    */
    const handoff = await dispatchPlanningContinuationIfCurrent({
      store: input.store,
      task: input.task,
      item: input.item,
      isPlannerLive: input.isPlannerLive,
      dispatch: () => {
        void input.dispatch()
          .then(() => input.onDispatchSettled?.())
          .catch(() => {});
      },
    });
    if (handoff === "dispatched") planningContinuationCapacityReasons.delete(runKey);
    return handoff;
  }
  // This snapshot is intentionally created lazily inside the coordinator drain.
  // A prior lane may have been finishing its own handoff before this task's
  // turn; a pre-drain project snapshot can admit into its newly occupied slot.
  let admissionSnapshot: Promise<{ count: number; ids: string[] }> | undefined;
  /*
  FNXC:PlanningContinuationDispatch 2026-11-16-16:20 (RUFU-1069):
  `plannerOrContinuationSuperseded` collapsed every decline into one flag that the caller could only
  read as "handled". `lastAdmission` keeps the reason for THIS row, so the flag is gone rather than
  kept beside a truer value.
  */
  let lastAdmission: PlanningContinuationAdmission | undefined;
  const getAdmissionSnapshot = () => admissionSnapshot ??= loadClaimSnapshot();
  await projectAdmissionCoordinator.admitNext({
    projectId: input.projectId,
    maxConcurrent: resolveAgentCapacityLimit({
      maxConcurrent: settings.maxConcurrent,
    }),
    claimed: async () => (await getAdmissionSnapshot()).count,
    claimedTaskIds: async () => (await getAdmissionSnapshot()).ids,
    refresh: async () => [{
      taskId: input.task.id,
      projectId: input.projectId,
      lane: "execute",
      consumesWorktree: false,
      createdAt: input.item.createdAt ?? input.task.createdAt,
      // FNXC:TaskQueueOrder 2026-09-17-12:07: Boost scope travels with the candidate.
      column: input.task.column,
      ...(input.task.columnMovedAt ? { columnMovedAt: input.task.columnMovedAt } : {}),
      ...(input.task.queueBoost ? { queueBoost: input.task.queueBoost } : {}),
      start: async () => {
        // The preflight above is only a fast path. This serialized check is the
        // ownership authority when concurrent drains race the same durable row.
        if (planningContinuationRuns.has(runKey)) {
          duplicateHandled = true;
          // The coordinator's task-keyed Set already contains the ORIGINAL
          // run's reservation. Accept this no-op candidate so its decline path
          // cannot release capacity owned by that still-running workflow.
          return true;
        }
        /*
        FNXC:PlanningConcurrencyCap 2026-12-12-14:31 (RUFU-1440):
        The planning-lane cap fences the point of use, not the fast path: the coordinator above
        already gave a PROJECT slot, but a project slot is not a planning slot. Without this check the
        continuation drain would keep resuming planning sessions up to the full project cap — the exact
        measured shape (23 planning continuations + 4 holders = 27/27) that starved WIP releases for an
        hour. The count is the durable population (running planning work items), re-read here under the
        serialized ownership authority so concurrent drains cannot race past it. A refusal reuses the
        existing `deferred-capacity` outcome: this IS a capacity refusal, the vocabulary stays closed.
        */
        /*
        FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
        The per-node arm. When this engine's registry row carries `max_planning_concurrency`, the
        numerator becomes THIS PROCESS's own in-flight planning continuations for this project
        (`planningContinuationRuns` keys are `${projectId}:${taskId}`), because the project-wide
        durable count IS the shared semaphore being removed: counting another node's sessions here
        would re-create the measured workhorse-01 starvation behind local-2's planning front. The
        triage specify path gates itself with the same cap over its own population
        (`this.processing`); the project `maxConcurrent` coordinator slot above binds both paths.
        */
        const nodePlanningCap = input.resolveNodePlanningCap
          ? await input.resolveNodePlanningCap().catch(() => undefined)
          : undefined;
        if (nodePlanningCap?.source === "node") {
          const runPrefix = `${input.projectId}:`;
          let inFlightContinuations = 0;
          for (const key of planningContinuationRuns) {
            if (key.startsWith(runPrefix)) inFlightContinuations += 1;
          }
          if (inFlightContinuations >= nodePlanningCap.cap) {
            lastAdmission = "deferred-capacity";
            return false;
          }
        } else {
          const planningCap = resolveMaxPlanningConcurrencySetting(settings);
          /*
          Fail-open: a store without the durable layer (or a failed read) cannot answer the planning
          count, and the PROJECT cap underneath still binds — refusing here would wedge planning on a
          measurement failure, which is the hostage shape AGENTS.md forbids for admission guards.
          */
          let planningSessions = 0;
          try {
            planningSessions = await countRunningPlanningSessions(input.store);
          } catch {
            planningSessions = 0;
          }
          if (planningSessions >= planningCap) {
            lastAdmission = "deferred-capacity";
            return false;
          }
        }
        /*
        FNXC:PlanningContinuationDispatch 2026-09-06-01:28:
        Capacity admission awaits mutable project state, so the planner can acquire ownership after
        the due-poll liveness sample. Fence the point of use with the planning lifecycle lock, then
        re-read both task and exact continuation snapshot before synchronously launching execution.
        Triage installs its running continuation under the same lock; whichever owner arrives first
        is visible to the other, and a superseded candidate declines without consuming capacity.
        */
        const admission = await dispatchPlanningContinuationIfCurrent({
          store: input.store,
          task: input.task,
          item: input.item,
          isPlannerLive: input.isPlannerLive,
          dispatch: () => {
            selected = true;
            planningContinuationRuns.add(runKey);
            // Keep the coordinator reservation for the whole resumed run. The task
            // can remain canonically inactive until its first workflow node writes a
            // pending lease; releasing at executor entry recreates the over-cap gap.
            let run: Promise<void>;
            try {
              run = input.dispatch();
            } catch (error) {
              planningContinuationRuns.delete(runKey);
              throw error;
            }
            void run.then(
              () => {
                planningContinuationRuns.delete(runKey);
                projectAdmissionCoordinator.releaseReservation(input.task.id);
                input.onDispatchSettled?.();
              },
              () => {
                planningContinuationRuns.delete(runKey);
                projectAdmissionCoordinator.releaseReservation(input.task.id);
              },
            ).catch(() => {});
          },
        });
        lastAdmission = admission;
        const dispatched = admission === "dispatched";
        return dispatched;
      },
    }],
  });
  /*
  FNXC:PlanningContinuationDispatch 2026-11-16-16:20 (RUFU-1069):
  The three declining outcomes used to share one `return true`, which is the sentence this card exists
  to delete. Each now answers as itself, and the drain turns each into a bound on this row. The
  capacity fallthrough below is unchanged: `start()` is reached only when the coordinator had a slot to
  give, so arriving here with no attempt recorded really does mean "the board is full".
  */
  if (selected) {
    planningContinuationCapacityReasons.delete(runKey);
    return "dispatched";
  }
  if (duplicateHandled) {
    // A run for this task appeared between the preflight and the serialized ownership check, so this
    // row is due while the task slot is held. Same named outcome as the preflight arm: from here the
    // two are the same fact, and both are proof the row cannot be dispatched this pass.
    planningContinuationCapacityReasons.delete(runKey);
    return "deferred-in-flight-leak";
  }
  if (lastAdmission && lastAdmission !== "dispatched") {
    planningContinuationCapacityReasons.delete(runKey);
    return lastAdmission;
  }
  const snapshot = await getAdmissionSnapshot();
  const limit = resolveAgentCapacityLimit({
    maxConcurrent: settings.maxConcurrent,
  });
  if (snapshot.count >= limit) {
    /*
    FNXC:ConcurrencyAdmission 2026-08-08-04:27:
    Direct workflow continuations bypass scheduler task-status handling. A full live-task cap must
    still be visible through the shared task log, using the same canonical-holder diagnostic as
    execute, triage, and merge admission; unchanged retries remain deduplicated.
    */
    const reason = formatAdmissionCapacityQueuedReason({
      gate: "maxConcurrent",
      limit,
      claimed: snapshot.count,
      holderTaskIds: snapshot.ids,
    });
    if (planningContinuationCapacityReasons.get(runKey) !== reason) {
      planningContinuationCapacityReasons.set(runKey, reason);
      await input.store.logEntry(input.task.id, reason);
    }
  }
  return "deferred-capacity";
}

/*
FNXC:MergeRebuild0919 2026-09-19-21:45:
Upstream's FN-332/FN-329 re-implementation of the file-scope continuation helpers (a second
`FILE_SCOPE_CONTINUATION_WAIT_PREFIX` / `fileScopeContinuationWaitReason` /
`dispatchPlanningContinuationIfCurrent` / `settlePlanningContinuationDispatch` /
`releaseFileScopeWaitingContinuations` cluster) landed here next to this line's older-in-name-only
but newer-in-fact cluster above, so the merge carried duplicate top-level declarations. This line's
cluster wins: its settlement CAS is fenced on the exact dispatch `leaseOwner`
(FNXC:PlanningContinuationDispatch 2026-09-09-22:33) and its release additionally refuses tasks with
an unmet `blockedBy` and items holding a lease (`expectedLeaseOwner: null`). Upstream's copies were
unreferenced by anything that survived the merge, so they are dropped rather than merged.
*/
/*
FNXC:PlanningContinuationDispatch 2026-09-17-01:05:
`workflow-continuation-capacity.test.ts` (pre-existing, not part of this reimplementation's scope)
pins `execute()` being invoked SYNCHRONOUSLY within the same microtask as this dispatcher's
`dispatch` closure — `admitPlanningContinuation` resolves "admitted" without awaiting the inner
run, so any additional `await` inserted before the `execute()` call (e.g. re-validating currency
via `dispatchPlanningContinuationIfCurrent`, which does its own async store reads) pushes the real
call past that tick and breaks the pinned ordering. Keep this dispatcher exactly as before;
`dispatchPlanningContinuationIfCurrent` / `settlePlanningContinuationDispatch` /
`releaseFileScopeWaitingContinuations` are exported standalone utilities instead, wired from
workflows/overlap-plan-revalidation.ts where no such same-tick contract exists.

FNXC:OverlapWaitSynchronization 2026-11-12-22:07 (RUFU-1003):
The wired-from name above is gone again — RUFU-1003 re-deleted that module, which FN-375 had retired
and af234684e3 had resurrected off a stale base. The release helper's live caller is the bridge below:
`createRuntimeSelfHealingManager` feeds every committed `OverlapBlockerRelease` to
`releaseFileScopeWaitingContinuations`, then kicks the continuation drain. The same-tick constraint on
this dispatcher is unchanged.
*/
export function createPlanningContinuationDispatcher(input: {
  store: TaskStore;
  projectId: string;
  execute: (task: Task) => Promise<void>;
  isPlannerLive?: (taskId: string) => boolean;
  kick?: () => void;
  onError?: (task: Task, item: WorkflowWorkItem, error: unknown) => void;
  /* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): threaded to admitPlanningContinuation. */
  resolveNodePlanningCap?: () => Promise<NodePlanningCapResolution | undefined>;
  /*
  FNXC:PlanningContinuationDispatch 2026-11-16-16:30 (RUFU-1069):
  The return type widened from `boolean` to the shared admission vocabulary. The same-tick contract
  above is untouched: the arm is decided by `admitPlanningContinuation`, which already resolved
  without awaiting the inner run, so naming the outcome adds no await before `execute()`.
  */
}): (task: Task, item: WorkflowWorkItem) => Promise<PlanningContinuationAdmission> {
  return (task, item) => {
    let kickAfterOwnershipRelease = false;
    return admitPlanningContinuation({
      store: input.store,
      projectId: input.projectId,
      task,
      item,
      isPlannerLive: input.isPlannerLive,
      /* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): per-node cap resolver passthrough. */
      resolveNodePlanningCap: input.resolveNodePlanningCap,
      dispatch: async () => {
        const leaseOwner = planningContinuationDispatchLeaseOwner(item);
        await input.execute(task).catch((error) => {
          input.onError?.(task, item, error);
        });
        kickAfterOwnershipRelease = await settlePlanningContinuationDispatch({
          store: input.store,
          taskId: task.id,
          itemId: item.id,
          leaseOwner,
        }) === "runnable";
      },
      /*
      FNXC:PlanningContinuationDispatch 2026-09-09-23:09:
      A completion that wins before dispatch settlement makes the exact work item runnable, but its
      wake must follow removal of the task-keyed run and capacity reservation. Otherwise the real
      drain mistakes the event-driven retry for a duplicate and waits for the periodic timer.
      */
      onDispatchSettled: () => {
        if (kickAfterOwnershipRelease) input.kick?.();
      },
    });
  };
}

/**
 * FNXC:WorkflowScheduling 2026-07-21-12:30:
 * Select due planning continuations whose task remains dispatchable.
 *
 * FNXC:WorkflowScheduling 2026-07-21-22:31:
 * Also exclude soft-deleted / archived / done tasks so archive-fallback rows
 * returned by getTask cannot re-enter plan-review after the card left the board.
 */
export function selectActionablePlanningContinuations(
  candidates: readonly PlanningContinuationCandidate[],
): Array<{ item: WorkflowWorkItem; task: Task }> {
  return candidates.flatMap((candidate) => {
    const resolved = resolvePlanningContinuationCandidate(candidate.item, candidate.task);
    return resolved.kind === "actionable" ? [{ item: resolved.item, task: resolved.task }] : [];
  });
}

export interface CliAgentAwaitingInputNotificationInfo {
  sessionId: string;
  notification: Record<string, unknown> | undefined;
}

function stableNotificationJson(value: unknown): string {
  if (value === undefined) {
    return "undefined";
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableNotificationJson(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const fields = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableNotificationJson(record[key])}`);
  return `{${fields.join(",")}}`;
}

function buildCliAgentNotificationDedupeKey(input: {
  projectId: string;
  info: CliAgentAwaitingInputNotificationInfo;
  session: CliSession | undefined;
}): string {
  const notificationFingerprint = createHash("sha256")
    .update(stableNotificationJson(input.info.notification ?? null))
    .digest("hex")
    .slice(0, 16);
  const waitingEpoch = input.session?.updatedAt ?? "unknown-waiting-epoch";
  return [
    "cli-agent",
    input.projectId,
    input.info.sessionId,
    CLI_AGENT_AWAITING_INPUT_EVENT,
    waitingEpoch,
    notificationFingerprint,
  ].join(":");
}

export function buildCliAgentAwaitingInputNotificationPayload(input: {
  projectId: string;
  info: CliAgentAwaitingInputNotificationInfo;
  session: CliSession | undefined;
  task: Task | undefined;
}): NotificationPayload {
  const taskId = input.session?.taskId ?? undefined;
  const adapterId = input.session?.adapterId;
  const notificationKind = typeof input.info.notification?.kind === "string"
    ? input.info.notification.kind
    : "waiting_on_input";

  return {
    ...(taskId ? { taskId } : {}),
    taskTitle: input.task?.title,
    taskDescription: input.task?.description,
    event: CLI_AGENT_AWAITING_INPUT_EVENT,
    metadata: {
      sessionId: input.info.sessionId,
      projectId: input.projectId,
      ...(adapterId ? { adapterId } : {}),
      notificationKind,
      notification: input.info.notification ?? null,
      // FNXC:ToolPermissionNotifications 2026-06-27-00:00: CLI adapters can emit duplicate waiting-on-input records for one blocked prompt. The external notification path carries a waiting-epoch plus prompt-fingerprint key so repeated telemetry for the same blocked prompt does not spam providers, while later tool requests in the same session still notify operators.
      notificationDedupeKey: buildCliAgentNotificationDedupeKey(input),
    },
  };
}

/**
 * InProcessRuntime runs a project within the main process.
 *
 * This is the default execution mode — all components (TaskStore, Scheduler,
 * Executor) share the same memory space and event loop.
 *
 * Features:
 * - Direct access to TaskStore and Scheduler via getter methods
 * - Synchronous event forwarding from TaskStore to runtime listeners
 * - Graceful shutdown with configurable timeout
 * - Automatic orphaned task recovery on startup
 *
 * Lifecycle boundary:
 * - Mesh networking services (PeerExchangeService + mDNS discovery) are process-level
 *   concerns owned by CLI startup paths (`runServe`/`runDashboard`) because discovery
 *   requires the final bound HTTP port. InProcessRuntime remains project-scoped and
 *   intentionally does not start process-level mesh services.
 *
 * @example
 * ```typescript
 * const config: ProjectRuntimeConfig = {
 *   projectId: "proj_abc123",
 *   workingDirectory: "/path/to/project",
 *   isolationMode: "in-process",
 *   maxConcurrent: 2,
 *   maxWorktrees: 4,
 * };
 *
 * const runtime = new InProcessRuntime(config, centralCore);
 * await runtime.start();
 *
 * // Access components directly
 * const taskStore = runtime.getTaskStore();
 * const scheduler = runtime.getScheduler();
 *
 * await runtime.stop();
 * ```
 */
/*
FNXC:CodeOrganization 2026-08-03-12:15:
Match executor formatGitRepositoryDetectionError: never interpolate the working directory into the
copy-paste safe.directory shell remedy (quote/metachar injection if pasted). Path stays in prose only.
*/
function formatRuntimeGitDetectionWarning(workingDirectory: string, detection: Extract<GitRepoDetection, { status: "error" }>): string {
  const stderr = detection.stderr.trim() || "git rev-parse --git-dir failed without stderr";
  const remedy = detection.reason === "dubious-ownership"
    ? " Resolve Git safe-directory ownership with: git config --global --add safe.directory <project-directory>"
    : "";
  return `Project directory "${workingDirectory}" could not be verified as a Git repository. ` +
    `Task execution will fail until the Git error is resolved. Git reported: ${stderr}.${remedy}`;
}

/**
 * FNXC:RunAudit 2026-08-20-06:06:
 * Credential rotation is runtime-owned recovery plumbing. Its optional audit adapter must use the
 * bounded seam so an unavailable telemetry sink cannot delay a production rotation candidate.
 */
/*
FNXC:OverlapScheduling 2026-09-07-15:03:
Runtime composition owns the completion-to-scheduler bridge. Startup and regression tests use this
single factory so the test cannot reconstruct SelfHealingManager with wiring that production omitted.
*/
export function createRuntimeSelfHealingManager(
  store: TaskStore,
  scheduler: Pick<Scheduler, "requestImmediateSchedule">,
  options: Omit<SelfHealingOptions, "onOverlapBlockersReleased">,
  continuations?: { kick: () => void },
): SelfHealingManager {
  return new SelfHealingManager(store, {
    ...options,
    onOverlapBlockersReleased: async (releases) => {
      await releaseFileScopeWaitingContinuations(store, releases);
      continuations?.kick();
      scheduler.requestImmediateSchedule();
    },
    /*
    FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
    The redrive kick bridge. Clearing a row's `retryAfter` makes it CLAIMABLE; the drain still only wakes
    on its own poll unless something rings it, so without this line the sweep's own repair sits idle for a
    full interval and the card is no better off when the pass finishes than when it started. Reuses the SAME
    `continuations` handle the overlap-release path already owns — a second, parallel wake channel is how a
    board ends up with two authorities disagreeing about when the drain runs.
    */
    onUnclaimedGraphWorkRedrive: () => {
      continuations?.kick();
      scheduler.requestImmediateSchedule();
    },
  });
}

export function createRuntimeCredentialRotationAuditAdapter(taskStore: TaskStore) {
  return async (mutationType: string, metadata: Record<string, unknown>): Promise<void> => {
    await emitBoundedRunAudit(taskStore, {
      taskId: typeof metadata.taskId === "string" ? metadata.taskId : undefined,
      agentId: typeof metadata.agentId === "string" ? metadata.agentId : "runtime",
      runId: generateSyntheticRunId("credential-instance-rotation", typeof metadata.taskId === "string" ? metadata.taskId : String(metadata.providerId ?? "unknown")),
      domain: "database",
      mutationType,
      target: String(metadata.providerId ?? "unknown"),
      metadata,
    });
  };
}

export class InProcessRuntime
  extends EventEmitter<ProjectRuntimeEvents>
  implements ProjectRuntime
{
  private status: RuntimeStatus = "stopped";
  private taskStore!: TaskStore;
  /**
   * FNXC:RuntimeStartupWiring 2026-06-24-09:55:
   * When the engine booted a PostgreSQL-backed TaskStore via
   * createTaskStoreForBackend, this holds the result's shutdown() handle so
   * the runtime's stop() path can release the connection pool and stop the
   * embedded PostgreSQL process (if one was started). Undefined on the legacy
   * SQLite path (the TaskStore owns its own SQLite teardown).
   */
  private backendShutdown?: () => Promise<void>;
  private scheduler!: Scheduler;
  private executor!: TaskExecutor;
  /*
  FNXC:CapacityModel 2026-07-28-20:10 (drop the cross-project cap):
  The global and project-scoped semaphores are DELETED. Capacity is two numbers
  per project; the machine-wide cap was a third limiter with a separate authority
  (a central-DB singleton row) that the per-project gates then had to be reconciled
  against. The scheduler/triage semaphore gate is now simply ABSENT rather than
  holding an infinite limit — absence cannot start binding again by accident.
  */
  private stuckTaskDetector?: StuckTaskDetector;
  /**
   * Per-project CLI Agent Executor runtime bundle (PTY manager + telemetry hub +
   * adapter registry + resume coordinator). Built in `start()` when the
   * `cliAgentExecutor` experimental flag is on; threaded into the executor +
   * self-healing/stuck seams; disposed in `stop()`.
   */
  private cliAgentRuntime?: BootstrappedCliAgentRuntime;
  private usageLimitPauser?: UsageLimitPauser;
  /** One runtime-owned cooldown map keeps executor and recovery paths coherent. */
  private credentialRotator?: CredentialInstanceRotator;
  /** FNXC:PlanReviewLease 2026-07-26-20:42: cluster node id stamped onto review-gate leases; undefined until start() resolves it, or if resolution fails. */
  private localNodeId?: string;
  /*
  FNXC:SlaveScopedDispatch 2026-12-09-14:58 (RUFU-1412):
  True when this process's own registry identity resolves to a type="remote" row - a scoped
  worker in the master/slave topology. Resolved once in start() next to localNodeId (same async
  registry read); the scheduler consumes it through a getter because its options are constructed
  before start() resolves the identity.
  */
  private slaveMode = false;
  private selfHealingManager?: SelfHealingManager;
  private leaseManager?: MeshLeaseManager;
  private leaseCentralClaimStore?: AsyncCentralClaimStore;
  private agentStore?: AgentStore;
  private heartbeatMonitor?: HeartbeatMonitor;
  private triggerScheduler?: HeartbeatTriggerScheduler;
  private reviewDispatchSweep?: ReviewDispatchSweep;
  private lastActivityAt: string = new Date().toISOString();
  private pluginRunner?: PluginRunner;
  private pluginStore?: PluginStore;
  private pluginLoader?: PluginLoader;
  private routineRunner?: RoutineRunner;
  private routineStore?: RoutineStore;
  private routineScheduler?: RoutineScheduler;
  private missionExecutionLoop?: MissionExecutionLoop;
  private missionAutopilot?: MissionAutopilot;
  private triageProcessor?: TriageProcessor;
  private workflowContinuationTimer?: ReturnType<typeof setInterval>;
  /*
  FNXC:EventDrivenDispatch 2026-09-18-00:40:
  FN-519 — advisory dispatch-wake state. Each field is cleared in `stopDispatchWakes()`; the store
  installation is identity-guarded so a stopping runtime cannot detach a successor's signal.
  */
  private dispatchWakeSignal?: import("@fusion/core").DispatchWakeSignal;
  private unsetDispatchWakeSignal?: () => void;
  private dispatchWakeListener?: import("@fusion/core").DispatchWakeListenerHandle;
  private dispatchWakeWiring?: import("./dispatch-wakes.js").DispatchWakeWiring;
  /** FNXC:EventDrivenDispatch 2026-09-18-00:40: FN-519 bounded "why did this card wait?" recorder. */
  private dispatchLatency?: import("../util/dispatch-latency.js").DispatchLatencyRecorder;
  private workflowContinuationDrainActive = false;
  /*
  FNXC:PlanningContinuationDispatch 2026-11-16-16:30 (RUFU-1069):
  One accounting instance per runtime, not per pass: its dedupe memory is the emission floor for a
  stalled window, and a fresh object each pass would forget it and re-emit every 2 s. Built lazily
  because the sinks read `this.taskStore`, which a field initializer would capture before the
  constructor assigns it.
  */
  private planningAccounting?: PlanningContinuationAccounting;
  private get planningContinuationAccounting(): PlanningContinuationAccounting {
    this.planningAccounting ??= createPlanningContinuationAccounting({
      nowMs: () => Date.now(),
      logEntryOnce: (taskId, input) => this.taskStore.logEntryOnce?.(taskId, input),
      emitAudit: (event) => {
        emitBoundedRunAudit(this.taskStore, {
          ...event,
          mutationType: event.mutationType as DatabaseMutationType,
          domain: "database",
          // FNXC:RunAuditRequiredColumns 2026-12-18-13:04 (RUFU-765): the narrowed seam's `metadata` is
          // `Record<string, unknown>`; spreading the typed outcome keeps the row's payload while satisfying
          // the index signature the loose arm used to waive.
          metadata: { ...event.metadata },
        });
        return Promise.resolve();
      },
    });
    return this.planningAccounting;
  }
  private workflowContinuationDrainSince = 0;
  private workflowContinuationDrainProgressAt = 0;
  private workflowContinuationDrainPhase = "idle";
  private workflowContinuationDrainPending = false;
  private workflowContinuationDrainGeneration = 0;
  /*
  FNXC:PlanReviewApproval 2026-08-04-00:26:
  Track the event edge and the durable approval marker. The marker covers engine restarts and
  cross-process updates that did not deliver the earlier awaiting-approval event.
  */
  private approvalHeldTaskIds = new Set<string>();
  private approvalReleasedTaskIds = new Set<string>();
  private messageStore?: MessageStore;
  /** FNXC:TaskDeleteNotice 2026-07-26-16:10: identity-guarded teardown for the delete-notice mailbox seam. */
  private unregisterTaskDeleteNoticeMailbox?: () => void;
  private chatStore?: ChatStore;
  /**
   * FNXC:RUFU121RuntimeProjectIdentity 2026-08-18-19:53:
   * RUFU-121 Step 4: cached project-identity resolution (ONCE per runtime start).
   * Both attach call sites share this promise so the central-core name lookup
   * runs a single time; a resolution failure degrades to { projectId, null }
   * and NEVER blocks runtime start.
   */
  private projectIdentityCache: Promise<{ projectId: string | null; projectName: string | null }> | null = null;
  private detachAgentLinkSync?: () => void;
  /**
   * Optional callback the runtime forwards to SelfHealingManager so that
   * stale-merge recovery can re-enqueue tasks immediately. Set by ProjectEngine
   * before `start()` via `setMergeEnqueuer`.
   */
  private mergeEnqueuer?: (taskId: string) => boolean;
  private mergeRequester?: (
    taskId: string,
    options?: { signal?: AbortSignal; graphOwnedPostMergeTraversal?: boolean },
  ) => Promise<import("@fusion/core").MergeResult>;
  private clearMergeActive?: (taskId: string) => void;
  private activeMergeTaskIdProvider?: () => string | null;
  private activeMergeStartedAtMsProvider?: () => number | null;
  private activeMergeAborter?: (taskId: string, reason: string) => boolean;
  /**
   * FNXC:Workspace 2026-06-22-16:40 (Phase D P1 TOCTOU): predicate that reports whether a task is
   * anywhere in ProjectEngine's in-memory merge pipeline (queued OR dequeued-and-merging). Set by
   * ProjectEngine before `start()` via `setMergePendingProvider`. Used by the workspace
   * self-healing reconcilers to avoid re-dispatching / reclaiming a task mid-dequeue→rawMerge.
   */
  private mergePendingProvider?: (taskId: string) => boolean | Promise<boolean>;
  /** ProjectEngine-owned no-verdict re-review fence, forwarded to automatic recovery owners. */
  private failedNoVerdictPreMergeReviewRerouter?: (task: import("@fusion/core").Task) => Promise<"rerouted" | "pending" | "changed" | "unavailable" | "not-applicable">;
  /** Tracks whether startup recovery was intentionally deferred due to pause state. */
  private startupRecoveryDeferred = false;
  /**
   * FNXC:ProjectRuntimeOff 2026-11-07-15:56:
   * The project's runtime gate. Starts open so construction order stays irrelevant; it is
   * narrowed from the persisted `runtimeEnabled` setting once the TaskStore is up, BEFORE any
   * lane registers itself. A gated-off project gets a read-only runtime: the TaskStore stays
   * live so the dashboard keeps serving board/cards/history reads.
   */
  private readonly laneGate = new RuntimeLaneGate(true);
  /** Prevent duplicate unpause recovery dispatches from racing each other. */
  private resumeAfterUnpauseRunning = false;
  private restartRecoveryCoordinator?: RestartRecoveryCoordinator;

  /**
   * @param config - Runtime configuration
   * @param centralCore - CentralCore reference for global coordination
   */
  constructor(
    private config: ProjectRuntimeConfig,
    private centralCore: CentralCore
  ) {
    super();
    this.setMaxListeners(100);
    runtimeLog.log(`Created InProcessRuntime for project ${config.projectId}`);
  }

  /*
  FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
  THIS engine's planning-cap resolution, cached because two consumers read it at different cadences
  (triage poll ~15 s, continuation drain ~2 s) and both would otherwise pay a `listNodes()` +
  `getSettings()` read per tick. The cache TTL is 60 s for an answer and 10 s for a failure: an
  unreachable central must not pin "no node answer" for a minute, and a healthy one does not need
  fresher-than-a-minute parameters (the operator edits a node row through the dashboard, and the
  engine picks the value up within one TTL).

  Fail-open contract: any read failure resolves `undefined`, which every consumer reads as "no node
  answer" and keeps the RUFU-1440 project-wide path. A refused cap measurement must never wedge
  planning — the project `maxConcurrent` room binds underneath either way.
  */
  private ownNodePlanningCapCache:
    | { at: number; resolution: NodePlanningCapResolution | undefined; failed: boolean }
    | undefined;

  private async resolveOwnNodePlanningCap(): Promise<NodePlanningCapResolution | undefined> {
    const now = Date.now();
    const cached = this.ownNodePlanningCapCache;
    if (cached && now - cached.at < (cached.failed ? 10_000 : 60_000)) {
      return cached.resolution;
    }
    try {
      const nodes = await this.centralCore.listNodes();
      const settings = await this.taskStore.getSettings();
      const resolution = resolveNodePlanningCap({
        nodes,
        configuredNodeName: resolveConfiguredNodeName(),
        settings,
      });
      this.ownNodePlanningCapCache = { at: now, resolution, failed: false };
      return resolution;
    } catch {
      this.ownNodePlanningCapCache = { at: now, resolution: undefined, failed: true };
      return undefined;
    }
  }

  /**
   * Start the runtime and initialize all subsystems.
   *
   * Initialization order:
   * 1. Initialize TaskStore
   * 2. Initialize Scheduler (with TaskStore)
   * 3. Initialize TaskExecutor (with TaskStore and global semaphore)
   * 4. Resume orphaned in-progress tasks
   * 6. Start scheduler
   */
  async start(): Promise<void> {
    if (this.status !== "stopped") {
      throw new Error(`Cannot start runtime: current status is ${this.status}`);
    }

    this.setStatus("starting");
    runtimeLog.log(`Starting InProcessRuntime for project ${this.config.projectId}`);

    try {
      // 1. Initialize TaskStore (use external if provided, otherwise create new)
      const {
        PluginStore: PluginStoreClass,
        PluginLoader: PluginLoaderClass,
        MessageStore: MessageStoreClass,
        // FNXC:BackendFlip 2026-06-26-14:40:
        // createTaskStoreForBackend is the startup factory that boots a
        // PostgreSQL-backed TaskStore. Post default-flip: it boots embedded PG
        // by default when DATABASE_URL is unset (the zero-config production
        // path) and external PG when DATABASE_URL is set. The engine is the primary construction site for `fn serve`
        // / dashboard: every project's TaskStore flows through
        // InProcessRuntime.start(). When the factory returns a backend result,
        // the engine owns the result's shutdown() for process teardown.
        createTaskStoreForBackend,
        buildConsumerId,
        createProjectScopedPluginMcpProvider,
        registerTaskDeleteNoticeMailbox,
        syncBackupRoutine,
      } = await import("@fusion/core");
      if (this.config.externalTaskStore) {
        this.taskStore = this.config.externalTaskStore;
        runtimeLog.log(`TaskStore provided externally for project ${this.config.projectId}`);
      } else {
        const backendBoot = await createTaskStoreForBackend({
          rootDir: this.config.workingDirectory,
          projectId: this.config.projectId,
          /* FNXC:CrossProcessDeleteObservation 2026-08-01-11:39: the engine owns this store, so its role-only identity is restart-stable and never derives from boot state. */
          consumerId: buildConsumerId("engine"),
          onMigrationProgress: this.config.onMigrationProgress,
          /*
          FNXC:EngineStartDiagnostics 2026-12-18-17:00 (RUFU-1309):
          This was the SECOND silent store boot in a lane start: a hang here at stage
          `runtime-start` left no phase trail, so the deadline could only name the stage. The
          observer the owning attempt built rides the runtime config and makes this boot
          attributable; absent keeps the pre-RUFU-1309 shape.
          */
          onBootStage: this.config.onBootStage,
        });
        // FNXC:PostgresFinalCutover 2026-07-14-17:20: Engine runtimes must fail
        // startup when PostgreSQL cannot boot; constructing a SQLite TaskStore is no longer valid.
        this.taskStore = backendBoot.taskStore;
        this.backendShutdown = backendBoot.shutdown;
        runtimeLog.log(
          `TaskStore initialized on PostgreSQL (${backendBoot.backend.mode}) for project ${this.config.projectId}`,
        );
      }

      /*
      FNXC:PlatformHandoff 2026-12-10-16:51 (RUFU-227):
      Composition-root install of the platform-defect target-store capability. Installing here
      makes the resolver reachable from BOTH heartbeat fn_task_create registration sites (no-task
      patrol and task-scoped) through the shared tool factory, and idempotent by design: every
      project runtime converges on one cached engine resolver (globalThis ambient seam), so a
      multi-project host never fights over ownership and no tool call boots a store (FN-7956).
      */
      installEnginePlatformTargetResolver();

      /*
      FNXC:ProviderRateLimitIsolation 2026-07-19-19:10:
      Every project runtime owns one usage-limit coordinator and shares it across executor, triage, reviewer, and merger surfaces. Runtime isolation replaced the old dashboard-level construction site; constructing it here prevents a silently undefined pauser while keeping a provider outage local to the affected project/task.
      */
      this.credentialRotator ??= new CredentialInstanceRotator({
        instanceSource: createFusionAuthStorage(),
        // FNXC:CredentialInstanceRotation 2026-08-01-11:05:
        // Rotation evidence is emitted through the runtime-owned audit seam. Metadata
        // is supplied by the rotator as ids/counts/outcomes only; audit failures stay
        // non-fatal so an observability outage cannot prevent rate-limit recovery.
        recordRunAuditEvent: createRuntimeCredentialRotationAuditAdapter(this.taskStore),
      });
      this.usageLimitPauser ??= new UsageLimitPauser(this.taskStore, {
        credentialRotator: this.credentialRotator,
      });

      // Initialize MessageStore early so TaskExecutor receives send_message capability.
      // FNXC:RuntimeSatelliteAsync 2026-06-24-12:45:
      // In backend mode, pass the AsyncDataLayer so MessageStore delegates to the
      // async helpers; otherwise pass the sync SQLite Database (legacy path).
      const messageLayer = this.taskStore.getAsyncLayer();
      if (!messageLayer) {
        throw new Error("PostgreSQL TaskStore did not expose its AsyncDataLayer");
      }
      // FNXC:PostgresMeshClaims 2026-07-14-17:31: Cross-node checkout and
      // recovery share the central.task_claims table through the project pool.
      this.leaseCentralClaimStore = new AsyncCentralClaimStore(messageLayer);

      // FNXC:CentralCore 2026-06-26-13:30:
      // In backend mode, attach the TaskStore's AsyncDataLayer to the shared
      // CentralCore so it migrates off its SQLite CentralDatabase and shares the
      // SAME PostgreSQL connection pool as everything else. The shared CentralCore
      // is constructed before the backend is resolved (serve.ts/daemon.ts), so we
      // attach the layer here once the TaskStore is available. If the CentralCore
      // is already in backend mode (constructed with the layer) this is a no-op
      // via the init() idempotency guard. Safe in legacy mode (messageLayer null).
      if (messageLayer && !this.centralCore.backendMode) {
        try {
          await this.centralCore.attachBackendLayer(messageLayer);
        } catch (err) {
          runtimeLog.warn(
            `Failed to attach backend layer to CentralCore: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      this.messageStore = new MessageStoreClass(null, { asyncLayer: messageLayer });

      /*
      FNXC:TaskDeleteNotice 2026-07-26-16:10:
      Core owns the delete path but has no mailbox, so it exposes a store-scoped seam and the
      runtime supplies the MessageStore. Registering here (rather than process-globally) keeps one
      project's "a task was deleted by someone who is not you" notice out of another project's
      inbox. A store with no registration degrades to no notice — never to a failed delete.
      */
      this.unregisterTaskDeleteNoticeMailbox = registerTaskDeleteNoticeMailbox(
        this.taskStore,
        this.messageStore,
      );
      await yieldEventLoop();

      // 2. Initialize Plugin system (PluginStore + PluginLoader + PluginRunner)
      // FNXC:SqliteFinalRemoval 2026-06-26-10:50:
      // In backend mode, pass the AsyncDataLayer so PluginStore delegates to the
      // async helpers; otherwise use the legacy SQLite path.
      const pluginLayer = this.taskStore.getAsyncLayer();
      if (!pluginLayer) {
        throw new Error("PostgreSQL TaskStore did not expose the plugin AsyncDataLayer");
      }
      this.pluginStore = new PluginStoreClass(this.config.workingDirectory, { asyncLayer: pluginLayer });
      await this.pluginStore.init();

      this.pluginLoader = new PluginLoaderClass({
        pluginStore: this.pluginStore,
        taskStore: this.taskStore,
      });

      this.pluginRunner = new PluginRunner({
        pluginLoader: this.pluginLoader,
        pluginStore: this.pluginStore,
        taskStore: this.taskStore,
        rootDir: this.config.workingDirectory,
      });
      await this.pluginRunner.init();
      /*
      FNXC:CliRuntimeRouting 2026-08-16-14:37:
      Publish this project's PluginRunner as the ambient default for bare
      `createFnAgent` callers (research providers, cron, evaluator, reflection,
      core DI lanes, dashboard side-lanes) so their sessions route CLI-runtime
      model selections (cursor-cli etc.) through the plugin runtime instead of
      dying in pi's model registry. Keyed by project root; createFnAgent matches
      the session cwd against registered roots so multi-project hosts stay
      project-scoped.
      */
      registerDefaultAgentPluginRunner(this.config.workingDirectory, this.pluginRunner);
      /*
       * FNXC:PluginMcpServers 2026-07-22-12:00:
       * FN-8491 installs the sole session-facing provider on the project store.
       * resolveMcpServersForStore consumes this filtered seam across every AI
       * lane; it never sees PluginRunner's raw contribution list.
       */
      const projectScopedPluginMcpProvider = createProjectScopedPluginMcpProvider(
        createRuntimePluginMcpProviderOptions({
          hostRootDir: this.config.workingDirectory,
          hostLoader: this.pluginLoader,
          PluginLoaderClass,
        }),
      );
      (this.taskStore as TaskStore & { getProjectScopedPluginMcpServers?: () => Promise<ReturnType<PluginRunner["getPluginMcpServers"]>> }).getProjectScopedPluginMcpServers = () => projectScopedPluginMcpProvider.get(this.taskStore);
      /*
       * FNXC:PluginMcpServers 2026-07-22-15:35:
       * FN-8491 / #2401 requires the runtime seam to use the core provider,
       * not an ad-hoc enabled-ID filter. The provider owns same-root caching
       * and non-persisting other-root discovery so all project contexts retain
       * their own plugin enablement state.
       */
      runtimeLog.log(`PluginRunner initialized`);

      await yieldEventLoop();

      // Reap half-initialized orphan worktree directories before execution.
      // This recovery is independent of the retired recycle pool.
      const { reapOrphanWorktrees } = await import("../worktree/worktree-pool.js");
      const settings = await this.taskStore.getSettings();
      /*
      FNXC:ProjectRuntimeOff 2026-11-07-15:56:
      Resolve the runtime gate here — the first point in startup that owns project settings and
      the last point before any periodic lane registers itself. A disabled project therefore
      never arms a timer, opens a LISTEN wake, or runs a sweep, while its TaskStore stays live
      for the dashboard read routes.
      */
      this.laneGate.apply(isProjectRuntimeEnabled(settings));
      try {
        const reaped = await reapOrphanWorktrees(this.config.workingDirectory, settings);
        if (reaped > 0) {
          runtimeLog.log(`Reaped ${reaped} half-initialized orphan worktree(s) on startup`);
        }
      } catch (err: unknown) {
        // Non-fatal — log and continue; a missed orphan is better than a failed start.
        const msg = err instanceof Error ? err.message : String(err);
        runtimeLog.warn(`reapOrphanWorktrees failed (continuing): ${msg}`);
      }

      const gitDetection = await detectGitRepository(this.config.workingDirectory);
      if (gitDetection.status === "not-repo") {
        runtimeLog.warn(
          `Project directory "${this.config.workingDirectory}" is not a Git repository. ` +
          `Task execution will fail until a Git repository is initialized. ` +
          `Run 'git init' in the project directory to enable worktree-based task execution.`,
        );
      } else if (gitDetection.status === "error") {
        runtimeLog.warn(formatRuntimeGitDetectionWarning(this.config.workingDirectory, gitDetection));
      }

      await yieldEventLoop();

      await yieldEventLoop();

      // 5a. Initialize AgentStore (required for scheduler assignment, reflection service, and heartbeat monitoring)
      // FNXC:SqliteFinalRemoval 2026-06-26-10:50:
      // In backend mode, pass the AsyncDataLayer so AgentStore delegates to the
      // async helpers; otherwise use the legacy SQLite path.
      let agentStoreForReflection: import("@fusion/core").AgentStore | undefined;
      try {
        const { AgentStore: AgentStoreClass } = await import("@fusion/core");
        const agentLayer = this.taskStore.getAsyncLayer();
        agentStoreForReflection = new AgentStoreClass({
          rootDir: this.taskStore.getFusionDir(),
          taskStore: this.taskStore,
          claimStore: this.leaseCentralClaimStore,
          projectId: this.config.projectId,
          ...(agentLayer ? { asyncLayer: agentLayer } : {}),
        });
        await agentStoreForReflection.init();
        runtimeLog.log("AgentStore initialized for reflection service");

        /*
         * FNXC:AgentStore 2026-07-09-08:15:
         * FN-7723 — this is the ONE long-lived engine AgentStore instance for
         * this project/runtime, so it is the only one that should opt into
         * cross-process change detection (fs.watch + poll re-emitting
         * agent:updated/agent:stateChanged). The CLI's short-lived AgentStore
         * (packages/cli/src/commands/agent.ts) and dashboard per-request
         * stores never call startWatching(). Failure here is non-fatal — the
         * 60s auditTimerRegistrations sweep remains the durable backstop.
         */
        try {
          await agentStoreForReflection.startWatching();
          runtimeLog.log("AgentStore cross-process change detection started");
        } catch (watchErr) {
          runtimeLog.warn(`AgentStore.startWatching() failed (falling back to the 60s audit sweep only):`, watchErr instanceof Error ? watchErr.message : watchErr);
        }
      } catch (agentErr) {
        runtimeLog.warn(`AgentStore initialization failed (reflection service will be unavailable):`, agentErr instanceof Error ? agentErr.message : agentErr);
      }
      this.agentStore = agentStoreForReflection;

      await yieldEventLoop();

      // 5. Initialize Scheduler
      /*
       * FNXC:PostgresMissionRuntime 2026-07-14-17:20:
       * Resolve one mission store for autopilot, scheduler, and validator-loop
       * behavior. Each consumer awaits the sync-or-async union, so backend mode
       * no longer disables mission execution or feature reconciliation.
       */
      let missionStore:
        | import("@fusion/core").MissionStore
        | import("@fusion/core").AsyncMissionStore
        | undefined;
      // FNXC:MissionStore 2026-06-28-12:45:
      // MissionAutopilot, Scheduler, and MissionExecutionLoop all await the
      // MissionStore | AsyncMissionStore contract, so one resolved instance
      // drives every mission lifecycle surface in both backends.
      let autopilotMissionStore:
        | import("@fusion/core").MissionStore
        | import("@fusion/core").AsyncMissionStore
        | undefined;
      try {
        const resolvedMissionStore = this.taskStore.getMissionStore();
        // Union store for the autopilot — works in both SQLite and PG backends.
        autopilotMissionStore = resolvedMissionStore;
        // FNXC:PostgresMissionRuntime 2026-07-14-17:20:
        // Scheduler and validator execution await the MissionStore union, so
        // PostgreSQL receives the same mission recovery/validation lifecycle.
        missionStore = resolvedMissionStore;
      } catch (msErr) {
        runtimeLog.warn(
          `MissionStore unavailable (${this.taskStore.isBackendMode() ? "backend mode" : "init error"}); mission autopilot disabled:`,
          msErr instanceof Error ? msErr.message : msErr,
        );
        missionStore = undefined;
        autopilotMissionStore = undefined;
      }
      this.missionAutopilot = autopilotMissionStore
        ? new MissionAutopilot(this.taskStore, autopilotMissionStore)
        : undefined;
      const missionAutopilot = this.missionAutopilot;

      // Initialize MissionExecutionLoop for validation cycle handling
      const missionExecutionLoop = missionStore
        ? new MissionExecutionLoop({
            taskStore: this.taskStore,
            missionStore,
            missionAutopilot: missionAutopilot
              ? {
                  notifyValidationComplete: async (featureId: string) => {
                    // Pass the feature's linked taskId to handleTaskCompletion, not the featureId
                    const feature = await missionStore.getFeature(featureId);
                    if (!feature?.taskId) {
                      return;
                    }
                    const slice = await missionStore.getSlice(feature.sliceId);
                    const milestone = slice ? await missionStore.getMilestone(slice.milestoneId) : undefined;
                    const missionId = milestone?.missionId;
                    if (missionId) {
                      const mission = await missionStore.getMission(missionId);
                      if (mission?.autopilotEnabled && !missionAutopilot.isWatching(missionId)) {
                        missionAutopilot.watchMission(missionId);
                      }
                    }
                    await missionAutopilot.handleTaskCompletion(feature.taskId);
                  },
                }
              : undefined,
            rootDir: this.config.workingDirectory,
            pluginRunner: this.pluginRunner,
            agentStore: this.agentStore,
            validationEvidenceProvider: this.config.createMissionValidationEvidenceProvider?.(this.taskStore),
          })
        : undefined;

      this.leaseManager = new MeshLeaseManager({
        taskStore: this.taskStore,
        agentStore: this.agentStore,
        getHandoffPolicy: () => this.taskStore.getSettings().then((settings) => settings.owningNodeHandoffPolicy),
        getExecutingTaskIds: () => this.executor?.getExecutingTaskIds() ?? new Set<string>(),
        centralClaimStore: this.leaseCentralClaimStore,
        projectId: this.config.projectId,
      });

      const autoClaimSnapshotManager = new AutoClaimSnapshotManager({ taskStore: this.taskStore });

      this.scheduler = new Scheduler(this.taskStore, {
        maxConcurrent: this.config.maxConcurrent,
        maxWorktrees: this.config.maxWorktrees,
        // FNXC:GlobalConcurrencyControls 2026-07-17-00:00: Feed the triage service's
        // live pre-planning in-flight count into the scheduler's stale-semaphore
        // recovery so a triage session holding a slot before it writes
        // status:"planning" is never mistaken for a leaked slot. Read lazily —
        // triageProcessor is constructed after the scheduler but exists by the
        // time the first scheduling pass runs.
        getInFlightTopLevelCount: () => this.triageProcessor?.getProcessingTaskIds().size ?? 0,
        // Planning and execution share project admission capacity; this callback only nudges discovery.
        onCapacityReleased: () => {
          this.triageProcessor?.requestImmediatePoll();
        },
        agentStore: this.agentStore,
        hasActiveAgentExecution: (agentId: string) => this.heartbeatMonitor?.getTrackedAgents().includes(agentId) ?? false,
        missionStore,
        missionAutopilot,
        missionExecutionLoop,
        leaseManager: this.leaseManager,
        onTaskFailed: (taskId) => {
          if (missionAutopilot) {
            void missionAutopilot.handleTaskFailure(taskId);
          }
        },
        onSchedule: (task) => {
          this.recordActivity();
          /*
          FNXC:EngineDiagnostics 2026-08-03-05:54:
          Redundant with scheduler `Starting ${id}` — keep the dispatch side-effect silent by default.
          */
          runtimeLog.debug(`Scheduled task ${task.id}`);
        },
        onBlocked: () => {},
        /* FNXC:SlaveScopedDispatch 2026-12-09-14:58: getter, not a value - slave mode is resolved
        in start() after the async registry read (same reason as the executor's getLocalNodeId). */
        isSlaveMode: () => this.slaveMode,
        /* FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458): getter, same reason as isSlaveMode - the registry id resolves in start(). */
        getOwnNodeId: () => this.localNodeId,
        validateNodeDispatch: async (nodeId) => {
          const mappedPath = await this.centralCore.getProjectNodePath(this.config.projectId, nodeId);
          const mappingVerdict = validateProjectNodeMapping({ nodeId, mappedPath });
          if (!mappingVerdict.allowed) {
            // The pre-existing refusal stays byte-identical and short-circuits: an unmapped node
            // never reaches the ownership leg, so the ownership read below is never spent on it.
            return mappingVerdict;
          }
          /*
          FNXC:RemoteDispatchWire 2026-12-08-09:47:
          RUFU-1328 acceptance clause 4 — one executor per routed task. A task routed to a REMOTE
          node that is not this engine must be refused HERE, not in the scheduler: the scheduler's
          node-routing leg already logs the reason once per task (wasNodeDispatchValidationBlocked)
          and refuses via refuseReservation(gate "node-routing"). The ownership resolution is the
          single per-card read the plan mandates (centralCore.getNode); the local identity comes
          from this.localNodeId (resolved once in start()), with getLocalPeerInfo() only as the
          unresolved-identity fallback — no second read is added per card beyond those two.
          Fail-open rules: an unresolvable target node or an unresolvable local identity keeps the
          mapping-only verdict (never fail-open on a KNOWN remote mismatch); the claim mutex and
          the execute-path ownership check remain the other guards.
          */
          let targetNode: { id: string; type: "local" | "remote" } | undefined;
          try {
            targetNode = await this.centralCore.getNode(nodeId);
          } catch {
            targetNode = undefined;
          }
          let localNodeId = this.localNodeId;
          if (localNodeId === undefined) {
            try {
              localNodeId = (await this.centralCore.getLocalPeerInfo()).nodeId;
            } catch {
              localNodeId = undefined;
            }
          }
          return decideNodeDispatch({ nodeId, mappedPath, targetNode, localNodeId });
        },
        snapshotManager: autoClaimSnapshotManager,

      });

      await yieldEventLoop();

      // 5a-cli. Initialize the CLI Agent Executor runtime (behind the
      // `cliAgentExecutor` experimental flag). Reuses the project's existing
      // PostgreSQL data layer; predicates feed self-healing + stuck-task seams.
      if (isExperimentalFeatureEnabled(settings, "cliAgentExecutor")) {
        /*
         * FNXC:CliAgentPostgres 2026-07-14-12:00:
         * The experimental executor is a supported PostgreSQL runtime surface;
         * enabling it must not silently disable sessions after the cutover.
         */
        try {
          const asyncLayer = this.taskStore.getAsyncLayer();
          if (!asyncLayer) {
            throw new Error("CLI Agent Executor requires the PostgreSQL data layer");
          }
          this.cliAgentRuntime = await createCliAgentRuntime({
            fusionDir: this.taskStore.getFusionDir(),
            /*
            FNXC:CliChatRecall 2026-08-20-09:19:
            RUFU-128 P0 fix: the recall backend (file/qmd/Stash) resolves
            .fusion/memory BENEATH the project root — pass the TaskStore's
            rootDir, NOT the .fusion dir (fusionDir above is the hook-scratch
            root, a different contract). The RUFU-120 call sites (dashboard
            chat, executor step sessions) all pass the project root.
            */
            projectRoot: this.taskStore.getRootDir(),
            asyncLayer,
            projectId: this.config.projectId,
            hookEndpointUrl: this.resolveCliAgentHookEndpointUrl(),
            /*
            FNXC:CliChatRecall 2026-08-19-19:30:
            RUFU-128: per-turn recall wiring for purpose=chat CLI sessions.
            The recall endpoint derives from the SAME loopback origin as the
            hook endpoint (sibling route); the settings getter reads FRESH
            settings on every spawn/recall (no caching) so a live memory
            toggle takes effect on the next prompt.
            */
            recallEndpointUrl: this.resolveCliAgentMemoryRecallEndpointUrl(),
            getSettings: async () => (this.taskStore ? await this.taskStore.getSettings() : undefined),
            onNotification: (info) => {
              /*
               * FNXC:ToolPermissionNotifications 2026-06-27-00:00:
               * CLI tool-permission prompts must notify operators through configured external providers, not only through in-app session state. Keep this callback wired to the active NotificationService so ntfy/webhook users see blocked terminal sessions.
               */
              void this.dispatchCliAgentAwaitingInputNotification(info);
            },
          });
          runtimeLog.log("CLI Agent Executor runtime initialized");
        } catch (cliErr) {
          runtimeLog.warn(
            `CLI Agent Executor runtime initialization failed (cli-agent nodes will report a config error):`,
            cliErr instanceof Error ? cliErr.message : cliErr,
          );
        }
      }

      // 5b. Initialize TaskExecutor
      this.stuckTaskDetector = new StuckTaskDetector(this.taskStore, {
        isCliSessionWaitingOnInput: this.cliAgentRuntime?.isCliSessionWaitingOnInput,
        onLoopDetected: (event) => this.executor?.handleLoopDetected(event) ?? Promise.resolve(false),
        onStuck: (event) => {
          this.triageProcessor?.markStuckAborted(event.taskId);
          this.executor?.markStuckAborted(event.taskId);
          runtimeLog.warn(`Task ${event.taskId} stuck (${event.reason}) — resuming in place`);
          /*
          FNXC:StrandedContinuationReclaim 2026-11-28-09:05 (RUFU-616 Step 5):
          The kill destroys the session; until now it left the continuation that session was holding in
          `running`, and every later dispatch re-read the card as a live agent. The census measured this on
          one card six times over (RUFU-1216: killed 6/6 times, `running@plan` surviving every park the kill
          itself authored).
          */
          this.settleStrandedClaimAfterStuckKill(event.taskId);
        },
      });

      // 5b. Initialize ReflectionStore for agent reflections
      let reflectionStoreForService: import("@fusion/core").ReflectionStore | undefined;
      try {
        const { ReflectionStore: ReflectionStoreClass } = await import("@fusion/core");
        reflectionStoreForService = new ReflectionStoreClass({ rootDir: this.taskStore.getFusionDir() });
        await reflectionStoreForService.init();
        runtimeLog.log("ReflectionStore initialized for reflection service");
      } catch (reflErr) {
        runtimeLog.warn(`ReflectionStore initialization failed (reflection service will be unavailable):`, reflErr instanceof Error ? reflErr.message : reflErr);
      }

      // 5c. Initialize AgentReflectionService (requires agentStore and reflectionStore)
      let recallCaptureWriter: import("@fusion/core").RecallCaptureWriter | undefined;
      try {
        const layer = this.taskStore.getAsyncLayer?.();
        if (layer) {
          const { createRecallCaptureWriter } = await import("@fusion/core");
          recallCaptureWriter = createRecallCaptureWriter({ layer, logger: runtimeLog });
        }
      } catch (captureInitError) {
        // FNXC:MemoryRecallCapture 2026-08-11-10:55: optional recall initialization cannot block runtime startup.
        runtimeLog.warn("Recall capture initialization failed; automatic capture remains disabled:", captureInitError instanceof Error ? captureInitError.message : captureInitError);
      }
      let reflectionService: import("../agents/agent-reflection.js").AgentReflectionService | undefined;
      if (agentStoreForReflection && reflectionStoreForService) {
        try {
          const { AgentReflectionService: AgentReflectionServiceClass } = await import("../agents/agent-reflection.js");
          reflectionService = new AgentReflectionServiceClass({
            agentStore: agentStoreForReflection,
            taskStore: this.taskStore,
            reflectionStore: reflectionStoreForService,
            rootDir: this.config.workingDirectory,
            ...(recallCaptureWriter ? { captureWriter: recallCaptureWriter } : {}),
          });
          runtimeLog.log("AgentReflectionService initialized");
        } catch (reflServiceErr) {
          runtimeLog.warn(`AgentReflectionService initialization failed:`, reflServiceErr instanceof Error ? reflServiceErr.message : reflServiceErr);
        }
      }

      let selfImproveService: import("../agents/agent-self-improve.js").AgentSelfImproveService | undefined;
      if (agentStoreForReflection && reflectionStoreForService) {
        try {
          const { AgentSelfImproveService: AgentSelfImproveServiceClass } = await import("../agents/agent-self-improve.js");
          selfImproveService = new AgentSelfImproveServiceClass({
            agentStore: agentStoreForReflection,
            reflectionStore: reflectionStoreForService,
            rootDir: this.config.workingDirectory,
          });
          runtimeLog.log("AgentSelfImproveService initialized");
        } catch (selfImproveErr) {
          runtimeLog.warn(`AgentSelfImproveService initialization failed:`, selfImproveErr instanceof Error ? selfImproveErr.message : selfImproveErr);
        }
      }

      /*
      FNXC:PrMergeAutoMerge 2026-08-09-10:59:
      Native auto-merge is project policy, so construct its CLI callbacks only
      after this runtime owns the TaskStore. A process-wide callback cannot
      safely infer which concurrently running project's setting applies.
      */
      const prNodeGithubOps = this.config.createPrNodeGithubOps?.(this.taskStore)
        ?? this.config.prNodeGithubOps;
      /*
      FNXC:SecretsEnvRuntimeWiring 2026-08-05-21:30:
      `secretsEnv` materializes only through fresh executor and heartbeat worktree acquisitions.
      Resolve the project-scoped store once at this composition boundary and share it with both
      consumers; omitting either dependency silently degrades that path to the defensive no-store skip.
      */
      const secretsStore = await this.taskStore.getSecretsStore();
      const executorOptions: TaskExecutorOptions = {
        /*
        FNXC:PlanReviewLease 2026-07-26-21:12:
        Getter, not a value: `this.localNodeId` is resolved later in start() (it needs an async
        CentralCore read), so capturing it here would freeze `undefined` and silently disable lease
        attribution. Reading it lazily at runner-construction time picks up the resolved id.
        */
        getLocalNodeId: () => this.localNodeId,
        /*
        FNXC:WorkflowAgentRouting 2026-08-07-22:39:
        FN-8764 made every role-classified graph node (execute / step-execute / review / merge)
        resolve a permanent principal through `options.agentStore`, and fail closed with
        `workflow-principal-routing-unavailable:<role>` when that store is absent. The runtime built
        the one long-lived engine AgentStore above but never handed it to the executor, so EVERY
        task deadlocked on entry to `steps#0:step-execute`: routing failed closed, the executor's
        `workflow-principal-*` hold branch swallowed the result as a recoverable wait, and the card
        sat in-progress with its foreach instance pinned `in-progress` and no session, no log, and
        no audit row. Wire the same instance the scheduler, triage, merger, and heartbeat already
        receive — an executor without it can no longer run any classified node at all.
        */
        agentStore: this.agentStore,
        usageLimitPauser: this.usageLimitPauser,
        credentialRotator: this.credentialRotator,
        stuckTaskDetector: this.stuckTaskDetector,
        cliAgentRuntime: this.cliAgentRuntime?.bundle,
        pluginRunner: this.pluginRunner,
        messageStore: this.messageStore,
        secretsStore,
        missionStore,
        reflectionService,
        // PR-entity nodes (U3): assemble the handler deps from the CLI-injected
        // GitHub ops (createPr/mergePr/respond) + the engine-owned store. The CLI
        // layer never holds a store reference; the engine binds it here. Absent
        // ops → undefined → the pr-* node kinds fail closed.
        /*
         * FNXC:GrokCliRouting 2026-07-15-09:58:
         * Thread this.pluginRunner into buildPrNodeDeps so pr-respond agent sessions share chat/executor Grok CLI plugin-runtime injection.
         */
        prNodes: prNodeGithubOps
          ? buildPrNodeDeps(() => this.taskStore, prNodeGithubOps, this.pluginRunner)
          : undefined,
        onSliceComplete: (slice) => {
          void this.scheduler.onSliceComplete(slice);
        },
        onStart: (task, worktreePath) => {
          this.recordActivity();
          /*
          FNXC:EngineDiagnostics 2026-08-03-05:54:
          Executor already emits `Starting ${id}` at dispatch; worktree path is also on
          worktree-created / node-acquired lines. Demote this echo to debug.
          */
          runtimeLog.debug(`Started executing task ${task.id} in ${worktreePath}`);
        },
        onComplete: (task) => {
          this.recordActivity();
          runtimeLog.log(`Completed task ${task.id}`);
          this.recordTaskCompletion(task.id, true);
        },
        onError: (task, error) => {
          this.recordActivity();
          runtimeLog.error(`Task ${task.id} failed:`, error.message);
          this.recordTaskCompletion(task.id, false);

          // Mission-linked failures should be re-queued to todo so autopilot retry
          // policies can decide whether to retry or block the feature.
          if (task.sliceId) {
            void (async () => {
              try {
                const latest = await this.taskStore.getTask(task.id);
                /*
                FNXC:WorkflowLifecycleColumns 2026-08-02-15:30 (fleet — GUARD AND DESTINATION together):
                A mission task that errored is requeued from the WIP lane back to the HOLD lane. Both ends were
                literals, so on a renamed board the guard never matched and the requeue never happened — the
                errored mission task stayed in the wip lane holding a slot, which is worse than a requeue that
                fails loudly.

                Converting the guard alone would be worse still: it would admit the card and then move it to a
                `todo` the board may not declare, `moveTask` rejects an unknown column, and the task stays put
                with an exception in the log. A board that declares no hold lane keeps the card in place
                deliberately — the same outcome it has today.
                */
                const requeueLifecycle = await resolveTaskLifecycleColumns(this.taskStore, task.id);
                const requeueWip = requeueLifecycle?.wip ?? "in-progress";
                const requeueHold = requeueLifecycle ? requeueLifecycle.hold : "todo";
                if (latest?.column === requeueWip && requeueHold !== undefined) {
                  await this.taskStore.moveTask(task.id, requeueHold as never);
                }
              } catch (moveErr) {
                runtimeLog.warn(`Failed to requeue mission task ${task.id} after error:`, moveErr);
              }
            })();
          }

        },
      };

      this.executor = new TaskExecutor(
        this.taskStore,
        this.config.workingDirectory,
        executorOptions
      );
      if (this.mergeRequester) {
        this.executor.setMergeRequester(this.mergeRequester);
      }
      if (this.failedNoVerdictPreMergeReviewRerouter) {
        this.executor.setFailedNoVerdictPreMergeReviewRerouter(this.failedNoVerdictPreMergeReviewRerouter);
      }

      await yieldEventLoop();

      // 6. Initialize HeartbeatMonitor (reuses AgentStore from step 5a)
      if (this.heartbeatMonitor) {
        // Already started — nothing to do
      }
      if (!this.heartbeatMonitor && this.agentStore) {
        const chatLayer = this.taskStore.getAsyncLayer();
        if (!chatLayer) throw new Error("Heartbeat ChatStore requires the project PostgreSQL AsyncDataLayer");
        /* FNXC:PostgresSatelliteCutover 2026-07-14-17:30: Engine chat services share the authoritative project PostgreSQL layer and never reopen SQLite. */
        this.chatStore ??= new ChatStore(chatLayer);
        await this.attachChatMemoryCaptureToExecutor();
        this.heartbeatMonitor = new HeartbeatMonitor({
          store: this.agentStore,
          agentStore: this.agentStore, // enables per-agent config resolution
          taskStore: this.taskStore,
          rootDir: this.config.workingDirectory,
          messageStore: this.messageStore,
          chatStore: this.chatStore,
          pluginRunner: this.pluginRunner,
          reflectionStore: reflectionStoreForService,
          reflectionService,
          selfImproveService,
          credentialRotator: this.credentialRotator,
          secretsStore,
          snapshotManager: autoClaimSnapshotManager,
          onMissed: (agentId, reason) => {
            runtimeLog.warn(`Agent ${agentId} missed heartbeat: ${reason}`);
          },
          onTerminated: (agentId, reason) => {
            runtimeLog.warn(`Agent ${agentId} terminated (unresponsive): ${reason}`);
          },
          onRunCompleted: (agentId, completedRun) => {
            if (this.executor) {
              void this.executor.resumeTaskForAgent(agentId).catch((err) => {
                runtimeLog.warn(`resumeTaskForAgent failed for ${agentId}: ${err instanceof Error ? err.message : String(err)}`);
              });
            }
            /*
             * FNXC:HeartbeatAdmission 2026-12-04-05:35 (RUFU-1119, code-review P1):
             * The run id travels with the completion edge because this callback fires as completeRun's LAST
             * statement while the round releases its lane-ledger entry only later (outer finally ->
             * untrackAgent). A drain that asked "is the lane busy?" here would race that release; carrying
             * the settling id lets the drain exclude the round that just closed and refuse only an unrelated
             * live session. withAgentStartLock still queues whatever the drain dispatches behind the
             * settling round, so the re-fire never overlaps the session that is winding down.
             */
            void this.triggerScheduler?.drainPendingAssignment(agentId, completedRun.id).catch((err) => {
              runtimeLog.warn(`drainPendingAssignment failed for ${agentId}: ${err instanceof Error ? err.message : String(err)}`);
            });
          },
          /*
           * FNXC:WorktreeAcquisition 2026-07-09-00:00:
           * A heartbeat-driven task worktree acquisition that exhausts its bounded
           * retry cap (agent-heartbeat.ts MAX_HEARTBEAT_WORKTREE_ACQUISITION_RETRIES)
           * is a real task failure that must be counted the same way `Executor`'s
           * `onError` counts a failure, so `performanceSummary.totalTasksFailed` /
           * project health stats are not silently starved (FN-7721).
           */
          onTaskAcquisitionExhausted: (taskId, detail) => {
            runtimeLog.error(`Heartbeat worktree acquisition exhausted retry cap for ${taskId}:`, detail);
            this.recordTaskCompletion(taskId, false);
          },
        });
        /*
        FNXC:ProjectRuntimeOff 2026-11-07-15:56:
        Every periodic engine driver registers its arm/disarm pair with the ONE runtime gate
        instead of guarding its own callback. With `settings.runtimeEnabled === false` the
        gate never armed this lane and never clears a live interval either, because there is
        no interval to clear — the project gets no work and no wakeups.
        */
        this.laneGate.register({
          name: "heartbeat-monitor",
          arm: () => this.heartbeatMonitor?.start(),
          disarm: () => this.heartbeatMonitor?.stop(),
        });
      }

      // 6a. Initialize HeartbeatTriggerScheduler (only if agentStore is available)
      if (this.agentStore) {
        this.triggerScheduler = new HeartbeatTriggerScheduler(
          this.agentStore,
          /* FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 4): the callback argument position is
             unchanged; the monitor's deferred-closure registry is passed as an option below so the stale-run
             reap drains an owed closure before it decides to reap the same run. */

          async (agentId, source, context: WakeContext) => {
            if (!this.heartbeatMonitor) return;

            await this.heartbeatMonitor.executeHeartbeat({
              agentId,
              source,
              triggerDetail: context.triggerDetail,
              taskId: typeof context.taskId === "string" ? context.taskId : undefined,
              triggeringCommentIds: Array.isArray(context.triggeringCommentIds)
                ? context.triggeringCommentIds.filter((id): id is string => typeof id === "string" && id.length > 0)
                : undefined,
              triggeringCommentType:
                context.triggeringCommentType === "steering"
                || context.triggeringCommentType === "task"
                || context.triggeringCommentType === "pr"
                  ? context.triggeringCommentType
                  : undefined,
              contextSnapshot: { ...context },
              /*
              FNXC:HeartbeatIdlePreflight 2026-11-01-01:05 (RUFU-268):
              Forward the scheduler gate's classification. Only the candidate-table kind makes the compact idle
              turn admissible; every other value, and its absence, keeps the full path. The narrowing goes
              through `asWakeSignalKind` — the same list the classifier is defined against — rather than a
              literal union copied here, because a copy is how a later kind would be dropped at exactly one of
              the two wiring sites.
              */
              fresherSignal: asWakeSignalKind(context.fresherSignal),
            });
          },
          this.taskStore,
          {
            isTaskExecuting: (taskId) => this.executor.getExecutingTaskIds().has(taskId),
            // Column-agent principal alignment (plan U5, R6): reverse-direction guard
            // — an override/defer column agent must not heartbeat concurrently with a
            // column-bound session it runs but is not assigned to.
            isAgentEffectivelyExecuting: (agentId) => this.executor.isAgentEffectivelyExecuting(agentId),
            /*
            FNXC:HeartbeatWakeDiscipline 2026-10-13 (STAS-300): the timer tick asks the monitor that
            owns the run store and the wake signals, so the gate and the prompt it guards read the
            same sources. No monitor means no answer, and an unanswered tick dispatches.

            FNXC:HeartbeatIdleBackoff 2026-11-01-00:35 (RUFU-268): the tick forwards its effective interval
            so the idle ladder measures against the period actually scheduled here (multiplier included).
            Keep this forwarding identical to the dashboard wiring in `commands/dashboard.ts` — the two
            sites are the only paths a timer tick can take, and a ladder wired to one and not the other is
            the divergence this step exists to prevent.

            FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119):
            That second site no longer exists: `new HeartbeatTriggerScheduler` has exactly ONE production
            construction in the workspace, this one (re-censused on this card; `commands/dashboard.ts` builds
            no scheduler). The sentence above is kept for its rule — a tick must never be schedulable from a
            place that skips these options — but the census, not the pair of names, is what an author adding a
            lane-scoped option must satisfy.
            */
            shouldSuppressTimerWake: async (agent, context) => this.heartbeatMonitor
              ? await this.heartbeatMonitor.decideTimerWake(agent, { source: "timer", intervalMs: context?.intervalMs })
              : { suppress: false },
            /*
            FNXC:HeartbeatTerminalBoundary 2026-11-20-01:35 (RUFU-783):
            The stale-run reap needs an in-process fact the scheduler does not own: whether the monitor is
            holding a run for this agent RIGHT NOW. Without it a cadence reap can close a row the same
            process is streaming into, which is the two-hosts-on-one-database failure reproduced inside one
            host. Wired here beside `shouldSuppressTimerWake` because the monitor owns the pending-run ledger
            and this is the only place both objects are in scope.
            */
            /*
            FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 4):
            One registry, two readers. The monitor authors a deferred closure when the terminal write drops;
            the reap drains it before deciding, so a run whose close is in flight is never also reaped.
            */
            runClosures: this.heartbeatMonitor ?? undefined,
            hasInProcessHeartbeatSession: (agentId, runId) =>
              this.heartbeatMonitor?.hasInProcessHeartbeatRun(agentId, runId) ?? false,
            /*
            FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119):
            The lane-scoped sibling of the option above, and it is NOT redundant with it: the row-scoped
            predicate answers only for the runId it is handed, so it goes silent the moment the accepted
            `fn_heartbeat_done` closes the row — the exact window where a tick or an assignment wake still
            dispatches a second round into a live session (RUFU-1119). No monitor means no answer, and an
            unanswered admission question dispatches, matching `shouldSuppressTimerWake` above.

            FNXC:HeartbeatAdmission 2026-12-04-05:35 (RUFU-1119, code-review P1):
            The optional second argument is the settling run id the completion edge carries, forwarded
            through so `drainPendingAssignment` can tell "the round that just closed" from "an unrelated
            live session". A timer tick and an assignment event pass none: no round is settling there, and
            any ledger entry at all refuses.
            */
            hasLiveHeartbeatSession: (agentId, exceptRunId) =>
              this.heartbeatMonitor?.hasLiveHeartbeatSession(agentId, exceptRunId) ?? false,
          },
        );
        this.laneGate.register({
          name: "heartbeat-trigger-scheduler",
          arm: () => this.triggerScheduler?.start(),
          disarm: () => this.triggerScheduler?.stop(),
        });

        // STAS-205: a card in review must get reviewer work from persisted state, not from
        // whichever reviewer patrol happens to look. Needs both the agent roster and the
        // heartbeat launcher, so it mounts inside the block where both exist.
        if (this.heartbeatMonitor) {
          this.reviewDispatchSweep = new ReviewDispatchSweep({
            store: this.taskStore,
            agentStore: this.agentStore,
            heartbeatMonitor: this.heartbeatMonitor,
          });
          this.laneGate.register({
            name: "review-dispatch-sweep",
            arm: () => this.reviewDispatchSweep?.start(),
            disarm: () => this.reviewDispatchSweep?.stop(),
          });
        }

        // Startup bootstrap for already-persisted agents. Ongoing lifecycle
        // updates are handled inside HeartbeatTriggerScheduler itself.
        const isHeartbeatEnabledAgent = (agent: import("@fusion/core").Agent) =>
          !isEphemeralAgent(agent) && agent.runtimeConfig?.enabled !== false;
        const isTickableHeartbeatState = (state: import("@fusion/core").AgentState) =>
          state === "active" || state === "running" || state === "idle";
        const isTimerManagedAgent = (agent: import("@fusion/core").Agent) =>
          isHeartbeatEnabledAgent(agent) && isTickableHeartbeatState(agent.state);


        // Register existing non-ephemeral, heartbeat-enabled agents in tickable states.
        try {
          const agents = await this.agentStore.listAgents();
          let registeredCount = 0;
          for (const agent of agents) {
            if (!isTimerManagedAgent(agent)) continue;
            const rc = agent.runtimeConfig;
            this.triggerScheduler.registerAgent(
              agent.id,
              {
                enabled: rc?.enabled as boolean | undefined,
                heartbeatIntervalMs: rc?.heartbeatIntervalMs as number | undefined,
                maxConcurrentRuns: rc?.maxConcurrentRuns as number | undefined,
              },
              { lastHeartbeatAt: agent.lastHeartbeatAt },
            );
            registeredCount++;
          }
          if (agents.length > 0) {
            runtimeLog.log(`Registered ${registeredCount} of ${agents.length} agents for heartbeat triggers`);
          }
        } catch (regErr) {
          runtimeLog.warn(`Failed to register agents for heartbeat triggers:`, regErr);
        }

        runtimeLog.log(`HeartbeatMonitor and TriggerScheduler initialized`);
      }

      // 7. Initialize TriageProcessor (task specification)
      // Created after AgentStore so per-agent custom instructions are available.
      this.triageProcessor = new TriageProcessor(
        this.taskStore,
        this.config.workingDirectory,
        {
          stuckTaskDetector: this.stuckTaskDetector,
          usageLimitPauser: this.usageLimitPauser,
          agentStore: this.agentStore,
          messageStore: this.messageStore,
          pluginRunner: this.pluginRunner,
          /* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): the poll gate reads this engine's node cap. */
          resolveNodePlanningCap: () => this.resolveOwnNodePlanningCap(),
          /* FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458): getter, same reason as the scheduler wiring - the registry id resolves in start(). */
          getOwnNodeId: () => this.localNodeId,
          onSpecifyStart: (t) => {
            this.recordActivity();
            /*
            FNXC:EngineDiagnostics 2026-08-01-18:11:
            Duplicate of triage's richer `Specifying ${id}: ${title}` planLog line. Keep this
            short runtime echo on debug (FUSION_DEBUG=runtime) so planning start is not double-logged.
            */
            runtimeLog.debug(`Specifying ${t.id}...`);
          },
          onSpecifyComplete: (t, report) => {
            // Activity is recorded for EVERY outcome: a planning session ran either
            // way, and idle detection must not depend on whether it released.
            this.recordActivity();
            void reactToSpecificationComplete({
              taskId: t.id,
              outcome: report.outcome,
              getTask: (id) => Promise.resolve(this.taskStore.getTask(id)),
              resolveIr: (id) => resolveWorkflowIrForTask(this.taskStore, id),
              /*
              FNXC:PlanningHandoffAtomicity 2026-08-13-03:49:
              The report carries the planning session's own durable work item id so the
              seeder can retire that exact predecessor row atomically with the successor
              install. Without it the seeder raced triage's finally-block terminal
              transition and bailed on its own caller (529 stranded cards in 18 days).
              */
              seed: (task, ir) => seedPreReleasePlanReviewContinuation(this.taskStore, task, ir, {
                retirePredecessorId: report.planningWorkItemId,
              }),
              kick: () => this.kickWorkflowContinuationProcessor(),
              log: (message) => runtimeLog.log(message),
              warn: (message) => runtimeLog.warn(message),
            }).catch((error) => {
              runtimeLog.error(`Failed to start Todo plan review for ${t.id}:`, error);
            });
          },
          onSpecifyError: (t, e) => {
            runtimeLog.error(`Triage failed for ${t.id}: ${e.message}`);
          },
          /*
          FNXC:EventDrivenDispatch 2026-09-18-00:40:
          FN-519 — a released planning owner must wake THREE consumers, not one:
            1. the execution lane (as before);
            2. the durable continuation consumer, so a Plan Review row published during the
               handoff is picked up now instead of on the 2 s interval;
            3. that card's own `planner-live` deferral, which no other owner lifts and which a
               bare wake cannot reach because the row has left the due window.
          Advisory throughout: the drain re-applies pause, approval, orphan, and capacity guards,
          so this decides WHEN the existing pass looks, never WHETHER the card may run.
          */
          onPlanningSlotReleased: (taskId?: string) => {
            void this.scheduler?.schedule();
            if (!taskId) {
              this.kickWorkflowContinuationProcessor();
              return;
            }
            void wakePlannerLiveDeferredContinuations({
              taskId,
              list: (id) => this.taskStore.listWorkflowWorkItemsForTask(id, { kinds: ["task"] }),
              transition: (itemId, state, patch) => this.taskStore.transitionWorkflowWorkItem(itemId, state, patch),
              kick: () => this.kickWorkflowContinuationProcessor(),
              warn: (message) => runtimeLog.warn(message),
            });
          },
        },
      );

      // Initialize RoutineScheduler (requires RoutineStore from FN-1519)
      try {
        const { RoutineStore: RoutineStoreClass } = await import("@fusion/core");
        // Verify RoutineStore actually has the expected methods (FN-1519 complete)
        if (typeof RoutineStoreClass.prototype.getDueRoutines === "function") {
          // FNXC:SqliteFinalRemoval 2026-06-26-10:55:
          // In backend mode, pass the AsyncDataLayer so RoutineStore delegates
          // to the async helpers; otherwise use the legacy SQLite path.
          const routineLayer = this.taskStore.getAsyncLayer();
          const routineStore = routineLayer
            ? new RoutineStoreClass(this.config.workingDirectory, { asyncLayer: routineLayer })
            : new RoutineStoreClass(this.config.workingDirectory);
          await routineStore.init();
          this.routineStore = routineStore;

          /*
          FNXC:SettingsBackups 2026-08-13-23:51:
          Backup settings can change while no engine is running, so startup must reconcile the
          durable backup routine before the scheduler's first immediate tick. This both creates
          an enabled schedule and removes a stale one when automatic backups are disabled.
          */
          try {
            await syncBackupRoutine(routineStore, await this.taskStore.getSettings());
          } catch (backupRoutineErr) {
            runtimeLog.warn("Database backup routine reconciliation skipped:", backupRoutineErr instanceof Error ? backupRoutineErr.message : backupRoutineErr);
          }

          if (this.heartbeatMonitor) {
            const aiPromptExecutor = await createAiPromptExecutor(this.config.workingDirectory);
            const routineRunnerOptions: RoutineRunnerOptions = {
              routineStore,
              heartbeatMonitor: this.heartbeatMonitor,
              rootDir: this.config.workingDirectory,
              taskStore: this.taskStore,
              aiPromptExecutor,
            };
            this.routineRunner = new RoutineRunner(routineRunnerOptions);

            this.routineScheduler = new RoutineScheduler({
              taskStore: this.taskStore,
              routineStore,
              routineRunner: this.routineRunner,
              pollIntervalMs: 60000,
              scope: "project", // Project-scoped execution — global routines run separately
            });
            this.laneGate.register({
              name: "routine-scheduler",
              arm: () => this.routineScheduler?.start(),
              disarm: () => this.routineScheduler?.stop(),
            });
            runtimeLog.log("RoutineScheduler initialized and started");
          }
        } else {
          runtimeLog.log("RoutineStore not available (FN-1519 types not complete) — skipping RoutineScheduler");
        }
      } catch (routineErr) {
        // Non-fatal — RoutineStore may not be exported if FN-1519 is not complete
        runtimeLog.warn("RoutineScheduler initialization skipped:", routineErr instanceof Error ? routineErr.message : routineErr);
      }

      await yieldEventLoop();

      // 7. Initialize SelfHealingManager
      {
        const chatLayer2 = this.taskStore.getAsyncLayer();
        if (!chatLayer2) throw new Error("Self-healing ChatStore requires the project PostgreSQL AsyncDataLayer");
        this.chatStore ??= new ChatStore(chatLayer2);
        await this.attachChatMemoryCaptureToExecutor();
      }
      /*
      FNXC:PlanReviewLease 2026-07-26-20:40:
      Resolve this engine's cluster node id once at start so review-gate leases can be attributed.
      Attribution is what lets self-healing tell "a lease my own dead process left behind" from "a
      peer node's lease that is genuinely running" — the former is reclaimed immediately, the latter
      keeps the 15-minute staleness floor. Fail-soft: on any error the id stays undefined, leases are
      written unattributed, and floor-only semantics (the pre-existing behavior) apply.

      FNXC:DelegationNodeIdentity 2026-12-09-14:37 (RUFU-1412):
      This same id is the `localNodeId` decideNodeDispatch compares against the routed target to
      enforce one-executor-per-routed-task. Resolving it as the type="local" row alone made a remote
      node refuse every task routed to ITSELF on a shared database (the type="local" row is the
      central's). resolveLocalRegistryNodeId resolves the configured node NAME first (a named node
      owns its registry row regardless of type) and falls back to type="local" only when no name
      matches, so the central and an unnamed node keep the exact prior behavior. The id is still
      resolved once here; the dispatch guard and lease attribution share it.
      */
      let localNodeId: string | undefined;
      let resolvedSlaveMode = false;
      /*
      FNXC:FullEngineOwnership 2026-12-10-21:50 (RUFU-1412):
      The remote-row identity no longer decides the mode by itself. A remote node with one or
      more ASSIGNED projects (central.projects.node_id) is a FULL engine: the boot filter
      (filterBootableProjects) restricts it to those projects, so its lanes need no task scope
      and the scheduler flag stays false. A remote node with zero assignments stays the SLAVE
      (WIP helper): routed-only task scope, exactly the pre-existing behavior. An assignment
      read failure fails safe to "slave" - never to full-board access (the measured bk3 leak).
      */
      try {
        const registeredNodes = await this.centralCore.listNodes();
        localNodeId = resolveLocalRegistryNodeId(registeredNodes, resolveConfiguredNodeName());
        const ownNode = registeredNodes.find((node) => node.id === localNodeId);
        let assignedProjectIds: string[] | undefined;
        if (ownNode && ownNode.type === "remote") {
          try {
            const allProjects = await this.centralCore.listProjects();
            assignedProjectIds = allProjects
              .filter((project) => project.nodeId === localNodeId)
              .map((project) => project.id);
          } catch (assignmentError) {
            runtimeLog.warn(
              `Could not read project assignments for node identity; failing safe to slave mode: ${assignmentError instanceof Error ? assignmentError.message : String(assignmentError)}`,
            );
            assignedProjectIds = undefined;
          }
        }
        const nodeRunMode = resolveNodeRunMode({ ownNode, assignedProjectIds });
        resolvedSlaveMode = nodeRunMode === "slave";
      } catch (error) {
        runtimeLog.warn(`Could not resolve local node id for review-gate lease attribution: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.localNodeId = localNodeId;
      this.slaveMode = resolvedSlaveMode;
      /*
      FNXC:SlaveLaneScope 2026-12-10-01:30 (RUFU-1412), extended by FNXC:FullEngineOwnership
      2026-12-10-21:50:
      Install the process task-scope exactly once, here, after the registry identity resolves.
      The scheduler gets the same flag through its isSlaveMode option; this call extends the
      contract to the three lanes that bypass the scheduler (triage planning discovery,
      ReviewDispatchSweep, executor unpause-resume). A SLAVE node (remote, zero assigned
      projects) installs the routed-only scope. A FULL engine and a master install undefined:
      the full engine's blast radius is already bounded by the boot filter (it only boots its
      assigned projects), so its lanes need no per-task scope - the exact pre-existing behavior
      for masters and for every unresolvable identity is preserved.
      */
      setSlaveTaskScope(resolvedSlaveMode ? localNodeId : undefined);

      this.selfHealingManager = createRuntimeSelfHealingManager(this.taskStore, this.scheduler, {
        rootDir: this.config.workingDirectory,
        /*
        FNXC:WedgeNotificationRouting 2026-12-11-00:52 (RUFU-720):
        Hand the manager the project identity its notification dispatch resolves
        against, so wedge/stall alerts route to this project's service.
        */
        projectId: this.config.projectId,
        localNodeId,
        agentStore: this.agentStore,
        isWorktreeResumeReserved: this.cliAgentRuntime?.isWorktreeResumeReserved,
        recoverCompletedTask: (task) => this.executor.recoverCompletedTask(task),
        recoverFailedPreMergeStep: (task) => this.executor.recoverFailedPreMergeWorkflowStep(task),
        /* FNXC:LifecycleContainment 2026-08-30-13:36: without this wiring the sweep's claim never reaches the recovery, so a refusal releases its claim and is re-narrated every five minutes. */
        recoverFailedPreMergeStepDetailed: (task, options) => this.executor.recoverFailedPreMergeWorkflowStepDetailed(task, options),
        rerouteFailedNoVerdictPreMergeReview: this.failedNoVerdictPreMergeReviewRerouter,
        getExecutingTaskIds: () => this.executor?.getExecutingTaskIds() ?? new Set<string>(),
        clearPhantomExecutorBinding: (taskId: string, options?: { preserveWorktrees?: boolean; externallyBlocked?: boolean }) => this.executor?.clearPhantomExecutorBinding(taskId, options),
        /*
        FNXC:NodeWorktreeIsolation 2026-07-29-06:05 (FN-6756):
        Wire the read-only liveness probe. self-healing.ts's own comment records that
        `releaseExecutorWorktreeOwnership` was a declared-but-never-wired option that
        silently no-opped; an unwired probe here would be worse — `?.() === true` is
        false when unwired, so every sweep gating on it would silently stop deferring
        for live sessions and the FN-6756 fix would evaporate without a test failing.
        */
        hasLiveSessionSurface: (taskId: string) => this.executor?.hasLiveSessionSurface(taskId) ?? false,
        /*
        FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
        The executor's own liveness answer, wired to the SAME probe `attemptExecutionRearm`'s two existing
        callers use. An unwired option here reads as "nothing is live" and would let the pass re-enter a
        step that a running session is already executing — the FN-6756 lesson one seam over: a `?.()` probe
        that production never wires fails silently, so it is wired at the same place its sibling is.
        */
        hasLiveExecutionSurface: (taskId: string) => this.executor?.hasLiveSessionSurface(taskId) ?? false,
        listWorktreeHolders: () => this.executor?.listWorktreeHolders() ?? [],
        // FNXC:PlanningEvacuation 2026-07-25-23:00: the executor owns the release safety conditions.
        releasePreExecutionWorktree: (taskId, reason) =>
          this.executor?.releasePreExecutionWorktree(taskId, reason) ?? Promise.resolve(false),
        recoverApprovedTriageTask: (task) => this.triageProcessor?.recoverApprovedTask(task) ?? Promise.resolve(false),
        getPlanningTaskIds: () => this.triageProcessor?.getPlanningTaskIds() ?? new Set<string>(),
        // FNXC:AbandonedPlanningClaim 2026-11-06-04:15 (RUFU-470): the claim's AGE, so the abandoned-
        // planning ceiling is measured on the planner's own clock instead of a wall guess.
        getPlanningClaimStartedAt: () => this.triageProcessor?.getPlanningClaimStartedAt() ?? new Map<string, number>(),
        // FNXC:TaskTiming 2026-07-20-12:00: orphan planning recovery must defer
        // while executor-owned graph Plan Review holds the sole planning anchor.
        hasActivePlanningWorkflowSession: (taskId) => this.executor?.hasActivePlanningWorkflowSession(taskId) ?? false,
        reserveAdvancedTriageRecovery: (taskId) => this.triageProcessor?.tryReserveAdvancedRecovery(taskId),
        evictStaleTriageProcessing: () => this.triageProcessor?.evictStaleProcessing() ?? new Set<string>(),
        /*
        FNXC:AbandonedPlanningClaim 2026-11-06-03:30 (RUFU-470):
        Two wires the abandoned-planning reclaim owner needs, both deliberately absent-safe.

        `releaseAbandonedPlanningClaim` unwired means the sweep DECLINES and records `premise-held`,
        never releases through a delete-only substitute — `evictStaleTriageProcessing` above is not an
        acceptable fallback for this population, because its deletes are guarded by a retention check
        this population is defined by failing.

        `getPlanningSessionLastActivityAt` is the only reader that can see a planner whose session left
        no canonical liveness footprint (FN-299: a worktree-less planner registers no active path, no
        `executingTaskLock`, no executor-active). `getAgentLogs` returns the TAIL in file order, so the
        newest row is the LAST element — scanning forward would measure the oldest row in the window and
        reclaim a live planner. Any unreadable, empty, or unparseable answer is `undefined` = UNPROVABLE,
        which the sweep refuses rather than reclaims (the RUFU-144/RUFU-350 rule).
        */
        releaseAbandonedPlanningClaim: (taskId, deps) =>
          this.triageProcessor?.releaseAbandonedPlanningClaim(taskId, deps)
            ?? Promise.resolve({ verdict: "retained-live", reason: "abort-unproven" } as const),
        /*
        FNXC:AgentLogLaneAttribution 2026-12-05-23:55 (RUFU-215):
        The silence gate is now BUILT from the production reader rather than inlined at this wiring site, so
        the consumer test injects the real scan over its fake store instead of a hand-rolled role match — the
        `row.agent !== "triage"` shape this card removes. The reader carries both fixes (`excludeLane:
        "heartbeat"` at the read, the shared lane predicate in place of the role match) and keeps the verdict
        contract this wiring site depends on: `undefined` = UNPROVABLE, which the sweep refuses rather than
        reclaims.
        */
        getPlanningSessionLastActivityAt: createAgentLogLaneActivityReader(this.taskStore, "triage"),
        enqueueMerge: this.mergeEnqueuer ? (taskId: string) => this.mergeEnqueuer?.(taskId) ?? false : undefined,
        requeueForAutoMerge: this.mergeEnqueuer ? (taskId: string) => this.mergeEnqueuer?.(taskId) ?? false : undefined,
        isTaskActive: (taskId: string) => this.executor.isTaskActive(taskId),
        clearMergeActive: this.clearMergeActive ? (taskId: string) => this.clearMergeActive?.(taskId) : undefined,
        getActiveMergeTaskId: () => this.activeMergeTaskIdProvider?.() ?? null,
        getActiveMergeStartedAtMs: () => this.activeMergeStartedAtMsProvider?.() ?? null,
        abortActiveMerge: this.activeMergeAborter
          ? (taskId: string, reason: string) => this.activeMergeAborter?.(taskId, reason) ?? false
          : undefined,
        // FNXC:Workspace 2026-06-22-16:40 (Phase D P1 TOCTOU): undefined provider → "not pending"
        // (graceful when unwired; existing guards still apply). In production it is always wired.
        isMergePending: this.mergePendingProvider ? (taskId: string) => this.mergePendingProvider?.(taskId) ?? false : undefined,
        leaseManager: this.leaseManager,
        hasActiveAgentExecution: (agentId: string) => this.heartbeatMonitor?.getTrackedAgents().includes(agentId) ?? false,
        resumeAssignedTaskForAgent: (agentId: string) => this.executor.resumeTaskForAgent(agentId),
        recoverActiveMissionValidations: async () => {
          if (!this.missionExecutionLoop) {
            return { recoveredCount: 0 };
          }
          return this.missionExecutionLoop.recoverActiveMissions();
        },
        reapStaleMissionValidatorRuns: async () => {
          if (!this.missionExecutionLoop) {
            return { reapedCount: 0 };
          }
          return this.missionExecutionLoop.reapStaleValidatorRuns(VALIDATOR_RUN_STALE_MAX_AGE_MS);
        },
        reconcileAllMissionFeatures: async () => this.scheduler.reconcileAllMissionFeatures("self-healing"),
        chatStore: this.chatStore,
        messageStore: this.messageStore,
        restartDurableAgentHeartbeat: async (agentId: string, context: { reason: string; attempt: number }) => {
          if (!this.heartbeatMonitor) {
            return false;
          }
          const run = await this.heartbeatMonitor.executeHeartbeat({
            agentId,
            source: "automation",
            triggerDetail: `self-healing durable-agent transient recovery (${context.reason}, attempt ${context.attempt})`,
            contextSnapshot: {
              selfHealing: {
                reason: context.reason,
                attempt: context.attempt,
                source: "durable-agent-transient-error-recovery",
              },
            },
          });
          return !!run;
        },
      }, {
        kick: () => this.kickWorkflowContinuationProcessor(),
      });
      /*
      FNXC:PauseGatedMaintenance 2026-08-13-03:08 (RUFU-076):
      SelfHealingManager.start() is now itself pause-aware: it registers the settings:updated re-arm
      listener unconditionally, but its periodic-maintenance timer is only armed when the project is not
      paused (globalPause/enginePaused). This call runs before the startup pause gate below, yet a
      project that starts paused never arms the setInterval that drives batch-1 git churn — fixing the
      production perf collapse where pausing every project failed to cut CPU because maintenance ran at
      the task-store/runtime level, not per-agent. The listener re-arms the timer on unpause.
      */
      this.laneGate.register({
        name: "self-healing-maintenance",
        arm: () => this.selfHealingManager?.start(),
        disarm: () => this.selfHealingManager?.stop(),
      });
      this.laneGate.register({
        name: "stuck-task-detector",
        arm: () => this.stuckTaskDetector?.start(),
        disarm: () => this.stuckTaskDetector?.stop(),
      });
      this.detachAgentLinkSync = attachAgentLinkSync({
        store: this.taskStore,
        agentStore: this.agentStore!,
        hasActiveAgentExecution: (agentId: string) => this.heartbeatMonitor?.getTrackedAgents().includes(agentId) ?? false,
        logger: runtimeLog,
      });
      this.restartRecoveryCoordinator = new RestartRecoveryCoordinator(this.taskStore, this.executor);

      // 8. Set up event forwarding from TaskStore
      this.setupEventForwarding();
      /*
      FNXC:CrossProcessDeleteObservation 2026-08-01-13:03:
      Engine-owned stores do not call watch(), so runtime startup owns durable delete observation.
      Start only after its bridge is attached so the initial poll cannot lose a cross-process delete.

      FNXC:TaskDeletionWorktrees 2026-09-07-12:00:
      SelfHealingManager is already started above, so its asynchronous worktree-cleanup listener exists
      before the first outbox poll can redeliver a remote deletion. Git cleanup remains outside both the
      outbox acknowledgement transaction and the original delete response.
      */
      await this.taskStore.startTaskDeletedOutboxConsumer();

      const startupSettings = await this.taskStore.getSettings();
      /*
      FNXC:ProjectRuntimeOff 2026-11-07-15:56:
      A runtime-off project defers the startup recovery sequence exactly like a paused one —
      it is a whole-board read plus git work, and the gate's claim is that an unloaded project
      issues none of those. `resumeStartupRecoverySequence` re-checks the gate, so a flip that
      happens while the sequence is queued stops it before it reads.
      */
      if (startupSettings.globalPause || startupSettings.enginePaused || !this.laneGate.isEnabled()) {
        this.startupRecoveryDeferred = true;
        runtimeLog.log(
          `Startup recovery deferred — ${
            startupSettings.globalPause ? "global pause" : "engine pause"
          } is active`,
        );
      } else {
        this.startupRecoveryDeferred = false;
        // Defer recovery sequence so the runtime start() returns quickly.
        // The sequence runs git operations and may resume orphaned tasks,
        // both of which can block the event loop for several seconds.
        // Running it in the background lets the HTTP server become
        // responsive sooner while still performing the recovery work.
        void this.resumeStartupRecoverySequence().catch((err) => {
          runtimeLog.error("Deferred startup recovery sequence failed:", err);
        });
      }

      // 11. Start scheduler and triage processor
      /*
      FNXC:ProjectRuntimeOff 2026-11-07-15:56:
      The scheduler pass is the minute-long read storm this gate exists to stop, and the
      triage poll is the other whole-board reader. Both stay unarmed while the project's
      runtime is off; `Scheduler.schedule()` additionally checks the gate at entry so a flip
      that lands mid-process stops the NEXT pass without touching the one in flight.
      */
      this.laneGate.register({
        name: "scheduler",
        arm: () => {
          this.scheduler?.setRuntimeGate(this.laneGate.isEnabled());
          this.scheduler?.start();
        },
        disarm: () => this.scheduler?.stop(),
      });
      this.laneGate.register({
        name: "triage-processor",
        arm: () => this.triageProcessor?.start(),
        disarm: () => this.triageProcessor?.stop(),
      });

      // 12. Start MissionExecutionLoop for validation cycle handling
      this.missionExecutionLoop = missionExecutionLoop;
      if (missionExecutionLoop) {
        this.laneGate.register({
          name: "mission-execution-loop",
          arm: () => this.missionExecutionLoop?.start(),
          disarm: () => this.missionExecutionLoop?.stop(),
        });
        // Recover active missions to re-enqueue pending validations
        void missionExecutionLoop.recoverActiveMissions().catch((err) => {
          runtimeLog.error("Failed to recover active missions:", err);
        });
      }

      // Mission crash recovery: restore autopilot state for missions that were active before crash
      /*
       * FNXC:PostgresMissionRuntime 2026-07-14-17:20:
       * Crash recovery and scheduler reconciliation use the same union store in
       * both backends; initialization errors remain fail-soft for engine boot.
       */
      let activeMissionStore:
        | import("@fusion/core").MissionStore
        | import("@fusion/core").AsyncMissionStore
        | undefined;
      // FNXC:MissionStore 2026-06-28-12:45: autopilot crash-recovery now runs in BOTH
      // backends. `recoverMissions` accepts the `MissionStore | AsyncMissionStore`
      // union and awaits every store call, so resolve the store WITHOUT an instanceof
      // gate here. Scheduler reconciliation now awaits that same union.
      let activeAutopilotMissionStore:
        | import("@fusion/core").MissionStore
        | import("@fusion/core").AsyncMissionStore
        | undefined;
      try {
        const resolvedActive = this.taskStore.getMissionStore();
        activeAutopilotMissionStore = resolvedActive;
        activeMissionStore = resolvedActive;
      } catch (error) {
        activeMissionStore = undefined;
        activeAutopilotMissionStore = undefined;
        runtimeLog.warn(`[runtime] mission crash recovery skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
      const activeMissionAutopilot = this.scheduler.getMissionAutopilot?.();
      if (activeAutopilotMissionStore && activeMissionAutopilot) {
        void activeMissionAutopilot.recoverMissions(activeAutopilotMissionStore);
      }

      // 13. Reconcile feature status for all active missions (not just autopilot)
      if (activeMissionStore) {
        void this.scheduler.reconcileAllMissionFeatures("startup");
      }

      // 14. Start MissionAutopilot background polling
      this.laneGate.register({
        name: "mission-autopilot",
        arm: () => this.missionAutopilot?.start(),
        disarm: () => this.missionAutopilot?.stop(),
      });

      try {
        await this.taskStore.updateSettings({ engineActiveSinceMs: Date.now() });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        runtimeLog.warn(`Failed to stamp engineActiveSinceMs on runtime start: ${message}`);
      }

      // 15. CLI Agent Executor: recover orphaned-live sessions left by a prior
      // engine death. Non-blocking; errors are logged, never thrown.
      if (this.cliAgentRuntime) {
        const cliRuntime = this.cliAgentRuntime;
        void cliRuntime.resumeCoordinator
          .recoverOnStart()
          .then((results) => {
            if (results.length > 0) {
              runtimeLog.log(`CLI Agent Executor recovered ${results.length} orphaned session(s) on start`);
            }
          })
          .catch((err) => {
            runtimeLog.warn(
              `CLI Agent Executor recoverOnStart failed (continuing):`,
              err instanceof Error ? err.message : err,
            );
          });
      }

      this.setStatus("active");
      /*
      FNXC:EventDrivenDispatch 2026-09-18-00:40:
      FN-519 — the interval STAYS, demoted from mechanism to backstop. Normal progress now comes
      from the wakes wired just below; the timer is what recovers a lost NOTIFY, a reconnection
      window, or a crash. Removing it would trade an explained wait for an unrecoverable stall.
      */
      this.laneGate.register({
        name: "workflow-continuation-pump",
        arm: () => {
          this.workflowContinuationTimer = setInterval(() => {
            this.kickWorkflowContinuationProcessor();
          }, WORKFLOW_CONTINUATION_POLL_MS);
          this.workflowContinuationTimer.unref?.();
        },
        disarm: () => {
          if (this.workflowContinuationTimer) clearInterval(this.workflowContinuationTimer);
          this.workflowContinuationTimer = undefined;
        },
      });
      /*
      FNXC:ProjectRuntimeOff 2026-11-07-15:56:
      Dispatch wakes are LISTEN connections that wake the continuation processor on NOTIFY —
      an event wakeup is still a wakeup, so a runtime-off project holds none of them open.
      */
      this.laneGate.register({
        name: "dispatch-wakes",
        arm: () => void this.startDispatchWakes(),
        disarm: () => void this.stopDispatchWakes(),
      });
      this.kickWorkflowContinuationProcessor();
      runtimeLog.log(`InProcessRuntime started for project ${this.config.projectId}`);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      /*
      FNXC:RuntimeStartupWiring 2026-07-14-18:18:
      A failed partial startup must unwind every initialized subsystem and the owned PostgreSQL backend before surfacing the original startup error. The normal stop path is deliberately safe against partially initialized fields.
      */
      try {
        await this.stop();
      } catch (cleanupError) {
        runtimeLog.warn(
          `Failed to fully unwind partial runtime startup: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        );
      }
      this.setStatus("errored");
      runtimeLog.error(`Failed to start InProcessRuntime:`, err.message);
      this.emit("error", err);
      throw err;
    }
  }

  /**
   * Close every process-local admission source without aborting work that is
   * already running. Development source reload uses this boundary before it
   * waits for the live-agent count to reach zero.
   */
  beginDrain(): void {
    if (this.status !== "active") return;

    this.setStatus("paused");
    if (this.workflowContinuationTimer) {
      clearInterval(this.workflowContinuationTimer);
      this.workflowContinuationTimer = undefined;
    }
    /*
    FNXC:EventDrivenDispatch 2026-09-18-00:40:
    FN-519 — a drain closes every process-local ADMISSION source, and an event wake is one. Leaving
    it subscribed would let a mutation re-open admission on a draining runtime, which is exactly
    what the drain exists to prevent. Fire-and-forget because beginDrain is synchronous by contract;
    the subscriptions are dropped synchronously inside and only the connection close is awaited.
    */
    void this.stopDispatchWakes();
    const admissionStops: Array<readonly [string, () => void]> = [
      ["self-healing manager", () => this.selfHealingManager?.stop()],
      ["routine scheduler", () => this.routineScheduler?.stop()],
      ["trigger scheduler", () => this.triggerScheduler?.stop()],
      ["review dispatch sweep", () => this.reviewDispatchSweep?.stop()],
      ["stuck task detector", () => this.stuckTaskDetector?.stop()],
      ["heartbeat monitor", () => this.heartbeatMonitor?.stop()],
      ["triage processor", () => this.triageProcessor?.stop()],
      ["scheduler", () => this.scheduler?.stop()],
      ["mission autopilot", () => this.missionAutopilot?.stop()],
      ["mission execution loop", () => this.missionExecutionLoop?.stop()],
    ];
    for (const [label, stop] of admissionStops) {
      try {
        stop();
      } catch (error) {
        runtimeLog.warn(
          `Failed to stop ${label} while draining ${this.config.projectId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    runtimeLog.log(`InProcessRuntime draining for ${this.config.projectId}`);
  }

  /**
   * Stop the runtime with graceful shutdown.
   *
   * Shutdown sequence:
   * 1. Set status to "stopping"
   * 2. Stop self-healing manager
   * 3. Stop routine scheduler
   * 4. Stop trigger scheduler
   * 5. Stop stuck task detector
   * 6. Stop heartbeat monitor
   * 7. Stop scheduler
   * 8. Stop mission execution loop
   * 9. Wait for executor to finish active tasks (with timeout)
   * 10. Shutdown plugin runner
   * 11. Drain and cleanup worktree pool
   * 12. Set status to "stopped"
   *
   * @throws Error if shutdown timeout is exceeded
   */
  async stop(options?: RuntimeStopOptions): Promise<void> {
    if (this.status === "stopped" || this.status === "stopping") {
      return;
    }

    this.setStatus("stopping");
    runtimeLog.log(`Stopping InProcessRuntime for project ${this.config.projectId}`);

    /*
    FNXC:PostgresResourceLifecycle 2026-07-14-18:42:
    Runtime shutdown owns the startup-factory backend handle. Capture and clear it before any subsystem cleanup so concurrent/retried stop calls cannot invoke it twice, then release it from finally even when settings, plugins, or worktree cleanup fails. The first subsystem error remains the observable stop failure; backend cleanup is best-effort and never masks it.
    */
    const backendShutdown = this.backendShutdown;
    this.backendShutdown = undefined;
    // FNXC:TaskDeleteNotice 2026-07-26-16:10: drop the mailbox seam first so a stopping runtime
    // cannot keep writing notices; the unregister is identity-guarded against a newer runtime.
    this.unregisterTaskDeleteNoticeMailbox?.();
    this.unregisterTaskDeleteNoticeMailbox = undefined;
    let stopError: Error | undefined;
    try {
      if (this.workflowContinuationTimer) {
        clearInterval(this.workflowContinuationTimer);
        this.workflowContinuationTimer = undefined;
      }
      // FNXC:EventDrivenDispatch 2026-09-18-00:40: FN-519 — release wakes before the consumers they
      // would otherwise reach after shutdown, and close the dedicated LISTEN connection.
      await this.stopDispatchWakes();
      // 2. Stop self-healing manager
      if (this.selfHealingManager) {
        this.selfHealingManager.stop();
        runtimeLog.log("SelfHealingManager stopped");
      }

      // 2c. Dispose the CLI Agent Executor runtime (scoped SIGKILL of this
      // runtime's own PTYs only — never the dashboard / port 4040).
      if (this.cliAgentRuntime) {
        try {
          await this.cliAgentRuntime.dispose();
          runtimeLog.log("CLI Agent Executor runtime disposed");
        } catch (cliErr) {
          runtimeLog.warn(
            `CLI Agent Executor dispose failed:`,
            cliErr instanceof Error ? cliErr.message : cliErr,
          );
        }
        this.cliAgentRuntime = undefined;
      }

      // 2. Stop routine scheduler (stops new routine triggers; in-flight executions continue)
      if (this.routineScheduler) {
        this.routineScheduler.stop();
        runtimeLog.log("RoutineScheduler stopped");
      }

      this.detachAgentLinkSync?.();
      this.detachAgentLinkSync = undefined;

      // 3. Tear down the ephemeral worker manager (detaches the
      // agent:stateChanged listener and clears in-memory tracking). Safe to
      // call when uninitialized.
      this.executor?.disposeEphemeralTimers();

      // 4. Stop trigger scheduler
      if (this.triggerScheduler) {
        this.triggerScheduler.stop();
        runtimeLog.log("TriggerScheduler stopped");
      }

      if (this.reviewDispatchSweep) {
        this.reviewDispatchSweep.stop();
        runtimeLog.log("ReviewDispatchSweep stopped");
      }

      // 4a. Stop AgentStore cross-process change detection (FN-7723). This
      // engine store is the only AgentStore instance in this process that
      // ever called startWatching(); stopping it here clears the fs.watch
      // handle and poll interval so shutdown does not leak them.
      if (this.agentStore) {
        try {
          this.agentStore.stopWatching();
          runtimeLog.log("AgentStore cross-process change detection stopped");
        } catch (watchStopErr) {
          runtimeLog.warn(`AgentStore.stopWatching() failed:`, watchStopErr instanceof Error ? watchStopErr.message : watchStopErr);
        }
      }

      // 4. Stop stuck task detector
      if (this.stuckTaskDetector) {
        this.stuckTaskDetector.stop();
        runtimeLog.log("StuckTaskDetector stopped");
      }

      // 5. Stop heartbeat monitor
      if (this.heartbeatMonitor) {
        /*
        FNXC:HeartbeatTerminalBoundary 2026-10-13-02:14:
        Process shutdown must cancel monitor-owned heartbeat sessions before it
        drops monitor admission. Persisted run state alone cannot stop a live
        provider request, so wait for each owner to settle its terminal boundary.
        */
        await Promise.allSettled(this.heartbeatMonitor.getTrackedAgents().map((agentId) => this.heartbeatMonitor!.stopRun(agentId)));
        this.heartbeatMonitor.stop();
        runtimeLog.log("HeartbeatMonitor stopped");
      }

      // 6. Stop triage processor (prevents new specifications)
      if (this.triageProcessor) {
        this.triageProcessor.stop();
        runtimeLog.log("TriageProcessor stopped");
      }

      // 7. Stop scheduler (prevents new task scheduling)
      if (this.scheduler) {
        this.scheduler.stop();
        runtimeLog.log("Scheduler stopped");
      }

      // 7. Stop mission autopilot background polling
      if (this.missionAutopilot) {
        this.missionAutopilot.stop();
        runtimeLog.log("MissionAutopilot stopped");
      }

      // 7. Stop mission execution loop
      if (this.missionExecutionLoop) {
        this.missionExecutionLoop.stop();
        runtimeLog.log("MissionExecutionLoop stopped");
      }

      // 7b. Abort in-flight bash subprocess trees on every active agent
      // session. Each bash command was spawned with `detached: true` (own
      // process group), so killing the worker alone leaks vitest / npm / build
      // grandchildren as orphans. This call routes through pi-coding-agent's
      // AbortController -> killProcessTree, taking down the whole subtree.
      if (this.executor) {
        try {
          this.executor.abortAllSessionBash();
          runtimeLog.log("Aborted in-flight bash subprocesses on active sessions");
        } catch (err) {
          runtimeLog.warn(`Failed to abort in-flight bash subprocesses: ${err}`);
        }
      }

      // 7c. Abort and dispose all in-flight AI sessions so shutdown does not
      // continue streaming LLM output or tool calls during the drain phase.
      if (this.executor) {
        try {
          await this.executor.abortAllInFlight("engine stop");
          this.executor.disposeStoreLifecycleDisposers();
          runtimeLog.log("Aborted in-flight executor AI sessions");
        } catch (err) {
          runtimeLog.warn(`Failed to abort in-flight executor AI sessions: ${err}`);
        }
      }

      // 8. Wait for active tasks to drain after aborting live sessions.
      /*
      FNXC:IsolationTransitionBlockers 2026-10-15-00:02 (RUFU-328):
      The isolation-transition guard may hand this shutdown an explicit drain budget it already paid for:
      the time a transition spent reading durable task state is time the drain no longer has. A carried
      number is authoritative — including `0`, which is what a `runtimeStopDrainMs: 0` setting means — and
      the settings read that supplies the default is skipped entirely when one arrives, because on that
      path the caller already paid for it inside the guard's time bound.

      No number means "derive your own", which is every historical caller (startup shutdown, `stopAll()`,
      engine stop): the same settings key, the same 2000 ms default, the same unbounded settings await
      this runtime has always made on that path.
      */
      const carriedDrainMs = typeof options?.drainMs === "number" && Number.isFinite(options.drainMs)
        ? Math.max(0, Math.floor(options.drainMs))
        : undefined;
      const settings = carriedDrainMs === undefined && this.taskStore
        ? await this.taskStore.getSettings()
        : undefined;
      const shutdownTimeout = carriedDrainMs ?? settings?.runtimeStopDrainMs ?? 2000;
      const startTime = Date.now();

      if (shutdownTimeout > 0) {
        const pollIntervalMs = Math.min(500, shutdownTimeout);
        /*
        FNXC:IsolationTransitionBlockers 2026-10-15-04:05 (RUFU-328):
        The drain used to wait on the in-memory metric alone, so a card whose durable row was a terminal
        `failed` park while an execution surface still reported it live held the shutdown for the whole
        window and finished in the `post-abort drain timeout` warning. Each poll now takes one bounded
        durable vote: a proven-empty blocker set means there is nothing left to wait FOR, so the drain
        ends at once and the residual-holder warning below still records the disagreement. A vote that
        cannot answer (no store, a hang, a rejection) counts as OCCUPIED — the historical behaviour — and
        a `0` remaining budget starts no read at all, so the loop's wall-clock bound grows by at most one
        deadline-clamped vote plus one poll interval. `settings` is reused from above: no second await.
        */
        const drainDeadlineMs = startTime + shutdownTimeout;
        while (Date.now() - startTime < shutdownTimeout) {
          const metrics = this.getMetrics();
          if (metrics.inFlightTasks === 0) {
            break;
          }
          const voteBudgetMs = Math.max(
            0,
            Math.min(ISOLATION_BLOCKER_READ_TIMEOUT_MS, drainDeadlineMs - Date.now()),
          );
          if (
            voteBudgetMs > 0 &&
            (await isolationDrainVoteIsSettled({
              executor: this.executor as unknown as WorktreeHolderHost | undefined,
              store: this.taskStore as unknown as IsolationBlockerReadStore | undefined,
              configuredDrainMs: shutdownTimeout,
              budgetMs: voteBudgetMs,
              entryAtMs: Date.now(),
            }))
          ) {
            runtimeLog.log(
              `Durable state proves the ${metrics.inFlightTasks} in-flight holder(s) have nothing left to drain — ending the post-abort drain early (the residual in-memory holder is the leak to repair)`,
            );
            break;
          }
          runtimeLog.log(
            `Waiting for ${metrics.inFlightTasks} in-flight tasks to complete...`
          );
          await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
        }
      }

      // Check if we timed out
      const finalMetrics = this.getMetrics();
      if (finalMetrics.inFlightTasks > 0) {
        runtimeLog.warn(
          `post-abort drain timeout: shutdown reached with ${finalMetrics.inFlightTasks} tasks still in-flight`
        );
      }

      /*
      FNXC:CapacityModel 2026-07-28-20:10 (drop the cross-project cap):
      The residual-slot return on stop is GONE with the scoped semaphore it drained.
      There is no shared cross-project pool left to leak INTO, so a session that
      skips its finally path can no longer strand capacity belonging to another
      project. Per-project capacity is derived from live task rows by the hold/
      release sweep, which recomputes occupancy every pass rather than tracking a
      counter that can drift.
      */

      // 8. Shutdown plugin runner
      if (this.pluginRunner) {
        // FNXC:CliRuntimeRouting 2026-08-16-14:37: retract the ambient default runner published at init so bare createFnAgent callers never resolve a shut-down runner.
        unregisterDefaultAgentPluginRunner(this.config.workingDirectory);
        await this.pluginRunner.shutdown();
        runtimeLog.log("PluginRunner shutdown complete");
      }

      this.leaseCentralClaimStore = undefined;

      this.setStatus("stopped");
      runtimeLog.log(`InProcessRuntime stopped for project ${this.config.projectId}`);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      stopError = err;
      this.setStatus("errored");
      runtimeLog.error(`Error during shutdown:`, err.message);
      this.emit("error", err);
    } finally {
      if (backendShutdown) {
        try {
          await backendShutdown();
        } catch (err) {
          runtimeLog.warn(
            `Backend shutdown failed: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
    }
    if (stopError) throw stopError;
  }

  /**
   * Get the current runtime status.
   */
  getStatus(): RuntimeStatus {
    return this.status;
  }

  /**
   * Register a callback used by SelfHealingManager to re-enqueue tasks for
   * auto-merge after clearing a stale `merging` status. Must be called before
   * `start()` because SelfHealingManager is constructed during startup.
   */
  setMergeEnqueuer(enqueueMerge: (taskId: string) => boolean): void {
    this.mergeEnqueuer = enqueueMerge;
  }

  /**
   * Wire the workflow-graph merge seam to ProjectEngine.onMerge. Late-bindable:
   * forwards immediately when the executor already exists, and is re-applied at
   * executor construction during start().
   */
  setMergeRequester(
    requestMerge: (
      taskId: string,
      options?: { signal?: AbortSignal; graphOwnedPostMergeTraversal?: boolean },
    ) => Promise<import("@fusion/core").MergeResult>,
  ): void {
    this.mergeRequester = requestMerge;
    this.executor?.setMergeRequester(requestMerge);
  }

  setMergeActiveClearer(clearMergeActive: (taskId: string) => void): void {
    this.clearMergeActive = clearMergeActive;
  }

  setActiveMergeTaskIdProvider(getActiveMergeTaskId: () => string | null): void {
    this.activeMergeTaskIdProvider = getActiveMergeTaskId;
  }

  setActiveMergeStartedAtMsProvider(getActiveMergeStartedAtMs: () => number | null): void {
    this.activeMergeStartedAtMsProvider = getActiveMergeStartedAtMs;
  }

  setActiveMergeAborter(abortActiveMerge: (taskId: string, reason: string) => boolean): void {
    this.activeMergeAborter = abortActiveMerge;
  }

  setMergePendingProvider(isMergePending: (taskId: string) => boolean | Promise<boolean>): void {
    this.mergePendingProvider = isMergePending;
  }

  setFailedNoVerdictPreMergeReviewRerouter(
    reroute: (task: import("@fusion/core").Task) => Promise<"rerouted" | "pending" | "changed" | "unavailable" | "not-applicable">,
  ): void {
    this.failedNoVerdictPreMergeReviewRerouter = reroute;
    this.executor?.setFailedNoVerdictPreMergeReviewRerouter(reroute);
  }

  /**
   * Resume executor/self-healing activity after an unpause transition.
   *
   * When startup recovery had been deferred, this replays the original startup
   * ordering so orphan resume and self-healing cannot race each other.
   */
  async resumeAfterUnpause(): Promise<void> {
    if (!this.taskStore || !this.executor || !this.selfHealingManager) {
      return;
    }
    if (this.resumeAfterUnpauseRunning) {
      return;
    }

    this.resumeAfterUnpauseRunning = true;
    try {
      const settings = await this.taskStore.getSettings();
      if (settings.globalPause || settings.enginePaused) {
        runtimeLog.log(
          `Unpause recovery still blocked — ${
            settings.globalPause ? "global pause" : "engine pause"
          } remains active`,
        );
        return;
      }

      if (this.startupRecoveryDeferred) {
        await this.resumeStartupRecoverySequence();
        this.startupRecoveryDeferred = false;
        return;
      }

      await this.executor.resumeOrphaned();
    } finally {
      this.resumeAfterUnpauseRunning = false;
    }
  }

  /**
   * FNXC:ProjectRuntimeOff 2026-11-07-15:56:
   * Whether this project's engine runtime is currently loaded. Read path callers never
   * consult it — the TaskStore serves reads either way.
   */
  isRuntimeEnabled(): boolean {
    return this.laneGate.isEnabled();
  }

  /**
   * FNXC:ProjectRuntimeOff 2026-11-07-15:56:
   * Apply a runtime on/off change to the live runtime: off disarms every registered lane
   * (intervals and LISTEN wakes included, so the project stops doing work AND stops being
   * woken); on re-arms exactly those lanes. Nothing here cancels or aborts a pass that is
   * already in flight — an in-flight pass finishes normally, which is the operator's stated
   * data-safety condition. Returns the lane names the change actually moved.
   */
  setRuntimeEnabled(enabled: boolean): { disarmed: string[]; armed: string[] } {
    const result = this.laneGate.apply(enabled);
    this.scheduler?.setRuntimeGate(enabled);
    runtimeLog.log(
      `Project runtime ${enabled ? "loaded" : "unloaded"} for ${this.config.projectId}`
      + `${result.disarmed.length ? ` (disarmed: ${result.disarmed.join(", ")})` : ""}`
      + `${result.armed.length ? ` (armed: ${result.armed.join(", ")})` : ""}`,
    );
    return result;
  }

  private async resumeStartupRecoverySequence(): Promise<void> {
    /*
    FNXC:ProjectRuntimeOff 2026-11-07-15:56:
    The sequence is queued (not armed), so a gate that closed while it sat in the microtask
    queue must stop it before its first read. No in-flight recovery is ever cancelled — this
    check runs before the sequence touches the store.
    */
    if (!this.laneGate.isEnabled()) {
      runtimeLog.log("Startup recovery sequence skipped — project runtime is off");
      return;
    }
    // Restart recovery decides when interrupted runs can safely resume versus
    // when they must be reset to todo for a clean retry.
    await this.restartRecoveryCoordinator!.recoverInterruptedRuns();

    /*
    FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
    A recycle re-attach (FUSION_RECYCLE_RESTART=1, set by the supervised parent that planned the swap)
    skips the full batch-1 startup recovery sweep — replaying it on every recycle is the tradeoff the
    opt-in `dashboardRecycle` setting documents. The restart recovery above is deliberately KEPT: a
    recycled child owns interrupted runs that must resume, and periodic self-healing maintenance still
    covers anything the skipped sweep would have repaired.
    */
    if (isRecycleReattachEnv()) {
      runtimeLog.log("Batch-1 startup recovery skipped — recycle re-attach (periodic maintenance still covers the gap)");
      return;
    }

    // Some "stuck" tasks are already orphaned by the time the runtime boots:
    // they no longer have a tracked session/worktree, so the stuck detector
    // cannot recover them. Delegate the startup recovery pass to
    // SelfHealingManager so the policy lives in one place.
    void this.selfHealingManager!.runStartupRecovery().catch((err) => {
      runtimeLog.error("Self-healing startup recovery failed:", err);
    });
  }

  /**
   * Get the project's TaskStore instance.
   * @throws Error if runtime has not been started
   */
  getTaskStore(): TaskStore {
    if (!this.taskStore) {
      throw new Error("TaskStore not initialized. Call start() first.");
    }
    return this.taskStore;
  }

  /**
   * FNXC:PlannerOversight 2026-07-13-23:05:
   * Expose TaskExecutor so ProjectEngine can wire session-advisor log flush.
   */
  getExecutor(): TaskExecutor | undefined {
    return this.executor;
  }

  /**
   * Get the AgentStore instance (if initialized).
   * Returns undefined before start() or if init fails.
   */
  getAgentStore(): import("@fusion/core").AgentStore | undefined {
    return this.agentStore;
  }

  /**
   * Get the MessageStore instance (if initialized).
   * Returns undefined before start() or if initialization fails.
   */
  getMessageStore(): import("@fusion/core").MessageStore | undefined {
    return this.messageStore;
  }

  /**
   * Get the ChatStore instance (if initialized).
   * Returns undefined before start() or if initialization fails.
   */
  getChatStore(): import("@fusion/core").ChatStore | undefined {
    return this.chatStore;
  }

  /**
   * FNXC:RUFU121RuntimeProjectIdentity 2026-08-18-19:53:
   * RUFU-121 Step 4: resolve this runtime's project identity ONCE per start —
   * projectId from the runtime config, projectName from CentralCore.getProject
   * (the Step 3 central accessor). Best-effort: an unreachable central DB, an
   * unknown project id, or a name-less row degrades projectName to null; the
   * per-project Stash session folder still resolves by the stable external_key
   * fusion-<projectId>. The cached promise is reused by both attach call sites.
   */
  private resolveProjectIdentity(): Promise<{ projectId: string | null; projectName: string | null }> {
    if (!this.projectIdentityCache) {
      const projectId = this.config.projectId ?? null;
      this.projectIdentityCache = (async () => {
        let projectName: string | null = null;
        if (projectId) {
          try {
            const project = await this.centralCore.getProject(projectId);
            if (project && typeof project.name === "string" && project.name.length > 0) {
              projectName = project.name;
            }
          } catch {
            // Central DB unreachable or not initialized — never block runtime start.
            projectName = null;
          }
        }
        return { projectId, projectName };
      })();
    }
    return this.projectIdentityCache;
  }

  /**
   * FNXC:MemoryCapture 2026-08-13-18:05:
   * RUFU-068: Once the project ChatStore exists, wire the executor's complete-chat memory
   * capture onto it so live conversations flow into the Stash memory backend as they happen
   * (best-effort / fail-closed). The facade attach is idempotent, so double-invocation from the
   * two `chatStore ??=` construction sites is safe.
   *
   * FNXC:RUFU121AttachIdentity 2026-08-18-19:53:
   * RUFU-121 Step 4: now async — resolves the project identity (cached, best-effort) and
   * passes it to the attach so captured events are stamped to the per-project Stash session
   * folder. Awaited at both runtime-start call sites; a resolution failure degrades to a
   * null name and never blocks startup.
   */
  private async attachChatMemoryCaptureToExecutor(): Promise<void> {
    if (!this.executor || !this.chatStore) return;
    try {
      const projectIdentity = await this.resolveProjectIdentity();
      this.executor.attachChatMemoryCapture(this.chatStore, projectIdentity);
    } catch (error) {
      runtimeLog.warn(
        `Chat memory capture attach failed (best-effort, non-blocking): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Get the project-scoped PluginRunner (if initialized).
   * Dashboard chat needs this runner, not the top-level PluginLoader, so
   * runtime hints such as `hermes` can resolve plugin runtimes correctly.
   */
  getPluginRunner(): PluginRunner | undefined {
    return this.pluginRunner;
  }

  /**
   * Get the project's Scheduler instance.
   * @throws Error if runtime has not been started
   */
  getScheduler(): Scheduler {
    if (!this.scheduler) {
      throw new Error("Scheduler not initialized. Call start() first.");
    }
    return this.scheduler;
  }

  clearTaskPauseAbortState(taskId: string): void {
    this.executor?.clearPauseAbortStateForManualRetry(taskId);
  }

  configurePrMonitoring(options: {
    prMonitor: PrMonitor;
    onClosedPrFeedback?: (taskId: string, prInfo: PrInfo, comments: PrComment[]) => void | Promise<void>;
  }): void {
    if (!this.scheduler) {
      throw new Error("Scheduler not initialized. Call start() first.");
    }

    this.scheduler.configurePrMonitoring(options);
  }

  /**
   * The one in-flight derivation this runtime owns, shared by the display estimate and the
   * decision-time observation so the two can never disagree about what "live" means.
   *
   * FNXC:WorktreeLiveness 2026-10-08-04:04 (RUFU-323):
   * `inFlightTasks` is read as "how much work is running", but it was derived from the raw size of the
   * executor's worktree-OWNERSHIP map. Ownership is not liveness: a card whose graph run ended in a
   * terminal park can keep its binding (the run's `finally` releases only external-execution checkouts),
   * so two already-failed cards kept the count above zero and `ProjectManager.restartProjectRuntime()`
   * refused the isolation transition with `{ kind: "active_tasks" }` for a project executing nothing.
   * The honest number is the count of worktree-holding tasks that are live on an execution surface,
   * which is what `TaskExecutor.getLiveWorktreeHolderCount()` answers through the canonical
   * `isTaskLiveForOverseerRetry` predicate (counted per task, so a workspace card holding N sub-repos
   * is one card, not N).
   *
   * The call is feature-detected on purpose. This derivation has three consumers — the `stop()`
   * post-abort drain loop, whose body errors are re-thrown by `stop()`, the value health reporting shows,
   * and the number `ProjectManager` guards on through `observeInFlight()` — and executor test doubles exist
   * that supply `activeWorktrees` without the facade (`engine-stop-aborts-execution.test.ts`). An object
   * that cannot prove liveness is therefore counted conservatively as BUSY (a bounded drain timeout or an
   * honest refusal) rather than as free, and the derivation can never throw. Production `InProcessRuntime`
   * always constructs a real `TaskExecutor`, so the facade is the path actually taken in the field.
   */
  private countLiveInFlightTasks(): number {
    const executor = this.executor as unknown as {
      activeWorktrees?: Map<string, unknown>;
      getLiveWorktreeHolderCount?: () => number;
    } | undefined;
    return !executor
      ? 0
      : typeof executor.getLiveWorktreeHolderCount === "function"
        ? executor.getLiveWorktreeHolderCount()
        : executor.activeWorktrees?.size ?? 0;
  }

  /**
   * Get current runtime metrics.
   */
  getMetrics(): RuntimeMetrics {
    const inFlightTasks = this.countLiveInFlightTasks();

    /*
    FNXC:CapacityModel 2026-07-28-20:10 (drop the cross-project cap):
    Active-agent load now comes from the executor's live worktree map rather than a
    semaphore counter. The counter was a second bookkeeping of the same fact and
    needed its own leak reaper when the two drifted.
    */
    const activeAgents = inFlightTasks;

    // Get memory usage if available
    const memoryBytes = process.memoryUsage?.().heapUsed;

    return {
      inFlightTasks,
      activeAgents,
      lastActivityAt: this.lastActivityAt,
      memoryBytes,
    };
  }

  /*
  FNXC:RuntimeInFlightProvenance 2026-10-18-11:21 (RUFU-332):
  This transport answers its own number synchronously from its own executor, so its answer is proven by
  construction — there is no round trip that could be stale and no transport that could be unreachable.
  It still has to ANSWER through the async seam: a guard that special-cased "in-process may skip the
  observation" would be a second, divergent decision rule, which is the thing this seam exists to remove.
  */
  async observeInFlight(): Promise<InFlightObservation> {
    return {
      inFlightTasks: this.countLiveInFlightTasks(),
      proven: true,
      source: "in-process",
    };
  }

  /*
  FNXC:IsolationTransitionBlockers 2026-10-15-00:02 (RUFU-328):
  Durability parity for the in-flight guard. `getMetrics()` above answers from the executor's in-memory
  holder map, which lags the durable board in both directions; this method is what the guard consults
  when that memory says busy. It reads the SAME holder ids the metric counted (so the two answers can
  never disagree about WHICH cards they are talking about), then lets `resolveIsolationBlockerAnswer`
  decide against durable rows under the module's two budgets.

  The drain-settings fetch happens here, bounded by the store-read constant, because `stop()` reaches
  the same setting through an unbounded await that pre-dates this change (left alone deliberately —
  fixing shutdown semantics is not this task's scope). Charging it inside the entry timestamp is what
  keeps one transition attempt inside one bound end to end.

  Every degradation is a `null` answer, never a throw and never `[]`: an executor double that cannot
  prove liveness is treated as live (busy), and a store that cannot answer keeps the caller on its
  historical refusal.
  */
  async getInFlightBlockers(options?: { budgetMs?: number }): Promise<IsolationBlockerAnswer> {
    const entryAtMs = Date.now();
    const budgetMs = options?.budgetMs ?? ISOLATION_BLOCKER_READ_TIMEOUT_MS;

    const settings = this.taskStore
      ? await withBoundedRead(() => this.taskStore.getSettings(), ISOLATION_BLOCKER_STORE_READ_TIMEOUT_MS)
      : null;
    const configuredDrainMs = settings?.runtimeStopDrainMs ?? 2_000;

    const answer = await resolveRuntimeIsolationBlockers({
      executor: this.executor as unknown as WorktreeHolderHost | undefined,
      store: this.taskStore as unknown as IsolationBlockerReadStore | undefined,
      configuredDrainMs,
      // The remaining budget, not the full one: the settings fetch above already spent part of it.
      // The resolver subtracts entry-elapsed once more, which under-estimates rather than exceeds.
      budgetMs: Math.max(0, budgetMs - (Date.now() - entryAtMs)),
      entryAtMs,
    });

    if (answer.taskIds === null) {
      runtimeLog.warn(
        `Isolation-transition durable read could not answer (${answer.reason ?? "unknown"}) for project ${this.config.projectId}; the guard stays on its in-memory refusal`,
      );
    }
    if (answer.contradictedInMemory?.length) {
      runtimeLog.warn(
        `Isolation-transition durable read contradicted the in-memory signal for ${answer.contradictedInMemory.join(", ")} (board says failed, an execution surface is still live); the durable park wins and the disagreement is the leak to repair`,
      );
    }
    if (answer.unknownIds?.length) {
      runtimeLog.log(
        `Isolation-transition durable read did not describe ${answer.unknownIds.join(", ")}; unknown cards block`,
      );
    }

    return answer;
  }

  /**
   * Get the HeartbeatMonitor instance (if initialized).
   * Returns undefined when agent monitoring is not available.
   */
  getHeartbeatMonitor(): HeartbeatMonitor | undefined {
    return this.heartbeatMonitor;
  }

  getSelfHealingManager(): SelfHealingManager | undefined {
    return this.selfHealingManager;
  }

  /**
   * Get the bootstrapped CLI Agent Executor runtime (if the experimental flag is
   * on and construction succeeded). The dashboard reads this to resolve the
   * project's TelemetryHub (hook route) and supply the cli-session transport.
   */
  getCliAgentRuntime(): BootstrappedCliAgentRuntime | undefined {
    return this.cliAgentRuntime;
  }

  private async dispatchCliAgentAwaitingInputNotification(
    info: CliAgentAwaitingInputNotificationInfo,
  ): Promise<void> {
    /*
    FNXC:WedgeNotificationRouting 2026-12-11-00:52 (RUFU-720):
    Resolve by this runtime's project id - the same identity already used for the
    payload and dedupe key below - so the event goes through this project's channels.
    The legacy global could route it to another project's notifier configuration.
    */
    const notificationService = getNotificationServiceForProject(this.config.projectId);
    if (!notificationService) {
      return;
    }

    const session = this.cliAgentRuntime?.bundle.store.getSession(info.sessionId);
    let task: Task | undefined;
    if (session?.taskId) {
      try {
        task = await this.taskStore.getTask(session.taskId);
      } catch {
        task = undefined;
      }
    }

    const payload = buildCliAgentAwaitingInputNotificationPayload({
      projectId: this.config.projectId,
      info,
      session,
      task,
    });
    await notificationService.dispatch(CLI_AGENT_AWAITING_INPUT_EVENT, payload);
  }

  /**
   * Resolve the dashboard CLI-agent hook ingestion endpoint URL. Prefers the
   * value threaded from server boot (once the listening port is known); falls
   * back to a localhost URL derived from `FUSION_DASHBOARD_PORT` (default 4040).
   */
  private resolveCliAgentHookEndpointUrl(): string {
    if (this.config.cliAgentHookEndpointUrl) {
      return this.config.cliAgentHookEndpointUrl;
    }
    const port = Number(process.env.FUSION_DASHBOARD_PORT) || 4040;
    return `http://127.0.0.1:${port}/api/cli-agent/hooks`;
  }

  /**
   * Resolve the dashboard CLI-agent memory-recall endpoint URL (RUFU-128).
   * Same loopback origin as the hook endpoint (a sibling route —
   * `/api/cli-agent/memory-recall`); the origin honors a threaded hook URL
   * (parsed) and otherwise falls back to `FUSION_DASHBOARD_PORT` (4040).
   */
  private resolveCliAgentMemoryRecallEndpointUrl(): string {
    let origin: string;
    if (this.config.cliAgentHookEndpointUrl) {
      try {
        origin = new URL(this.config.cliAgentHookEndpointUrl).origin;
      } catch {
        origin = `http://127.0.0.1:${Number(process.env.FUSION_DASHBOARD_PORT) || 4040}`;
      }
    } else {
      const port = Number(process.env.FUSION_DASHBOARD_PORT) || 4040;
      origin = `http://127.0.0.1:${port}`;
    }
    return `${origin}/api/cli-agent/memory-recall`;
  }

  /**
   * Get the HeartbeatTriggerScheduler instance (if initialized).
   * Returns undefined when agent monitoring is not available.
   */
  getTriggerScheduler(): HeartbeatTriggerScheduler | undefined {
    return this.triggerScheduler;
  }

  /**
   * Get the RoutineRunner instance (if initialized).
   * Returns undefined when RoutineStore is not available.
   */
  getRoutineRunner(): RoutineRunner | undefined {
    return this.routineRunner;
  }

  /**
   * Get the RoutineStore instance (if initialized).
   * Returns undefined when RoutineStore is not available.
   */
  getRoutineStore(): RoutineStore | undefined {
    return this.routineStore;
  }

  /**
   * Get the RoutineScheduler instance (if initialized).
   * Returns undefined when RoutineStore is not available.
   */
  getRoutineScheduler(): RoutineScheduler | undefined {
    return this.routineScheduler;
  }

  /**
   * Get the TriageProcessor instance (if initialized).
   * Returns undefined before start() completes.
   */
  getTriageProcessor(): TriageProcessor | undefined {
    return this.triageProcessor;
  }

  /**
   * Get the MissionAutopilot instance (if initialized).
   * Returns undefined when no MissionStore is available.
   */
  getMissionAutopilot(): MissionAutopilot | undefined {
    return this.missionAutopilot;
  }

  /**
   * Get the MissionExecutionLoop instance (if initialized).
   * Returns undefined when no MissionStore is available.
   */
  getMissionExecutionLoop(): MissionExecutionLoop | undefined {
    return this.missionExecutionLoop;
  }

  /**
   * FNXC:WorkflowScheduling 2026-07-21-12:20:
   * Wake the durable task-continuation consumer in a microtask so triage can
   * release its own execution slot before continuation dispatch begins.
   */
  /*
  FNXC:EventDrivenDispatch 2026-09-18-00:40:
  FN-519 — install the advisory wake signal, its cross-process transport, and the subscriptions
  that bind it to this runtime's existing consumers.

  Order matters and is the server's contract, not a preference: LISTEN is registered first, and the
  catch-up kick runs only AFTER registration succeeds, because nothing is delivered for the window
  before LISTEN (https://www.postgresql.org/docs/15/sql-listen.html). A degraded transport is NAMED
  in the log and leaves the durable rows plus the periodic backstop intact — it never falls back to
  the pooler and never fails startup.
  */
  private async startDispatchWakes(): Promise<void> {
    if (!this.taskStore) return;
    try {
      const {
        createDispatchWakeSignal,
        notifyDispatchWakeWithinTransaction,
        resolveDispatchWakeProjectKey,
        startDispatchWakeListener,
      } = await import("@fusion/core");
      const {
        createDispatchWakeTransport,
        resolveRemoteWakeProjectId,
        wireDispatchWakes,
      } = await import("./dispatch-wakes.js");

      const projectId = this.taskStore.getRootDir();
      const layer = this.taskStore.getAsyncLayer?.() ?? null;
      /*
      FNXC:EventDrivenDispatch 2026-09-18-14:27:
      FN-519 — subscribe under the SAME key the publishers name. The admission coordinator keeps its
      own root-directory key space (`projectId`); only the wake routing uses the partition identity.
      */
      const wakeProjectId = resolveDispatchWakeProjectKey({
        projectId: layer?.projectId ?? this.taskStore.getProjectId?.() ?? null,
        rootDir: projectId,
      });
      const { createDispatchLatencyRecorder } = await import("../util/dispatch-latency.js");
      this.dispatchLatency = createDispatchLatencyRecorder({
        host: this.taskStore as unknown as import("../util/emit-bounded-run-audit.js").RunAuditSinkHost,
      });
      /*
      FNXC:EventDrivenDispatch 2026-09-18-14:27:
      FN-519 — canonical task/settings publications must also reach OTHER processes, not only the
      local consumers. Without this transport a card created or moved by the CLI, or a settings
      change written by a second store, woke nothing remotely and waited for a periodic sweep.

      Fire-and-forget on the layer's pooled handle: `notifyDispatchWakeWithinTransaction` absorbs
      its own failures, so a publish can never delay, fail, or roll back the mutation that caused
      it. Remote deliveries are never re-published (the signal itself refuses `remote` events), so
      two engines cannot bounce the same wake between them.
      */
      const transport = layer
        ? createDispatchWakeTransport({
          execute: (query: unknown) =>
            (layer.db as unknown as { execute(q: unknown): Promise<unknown> }).execute(query),
          notify: notifyDispatchWakeWithinTransaction,
          warn: (message: string) => runtimeLog.debug(message),
        })
        : undefined;
      const signal = createDispatchWakeSignal({
        transport,
        warn: (message) => runtimeLog.warn(message),
      });
      this.dispatchWakeSignal = signal;
      this.unsetDispatchWakeSignal = this.taskStore.setDispatchWakeSignal(signal);

      this.dispatchWakeWiring = wireDispatchWakes({
        projectId,
        wakeProjectId,
        kickContinuations: () => this.kickWorkflowContinuationProcessor(),
        kickScheduler: () => { void this.scheduler?.schedule(); },
        kickPlanning: () => { this.triageProcessor?.requestImmediatePoll(); },
        dispatchWake: signal,
        warn: (message) => runtimeLog.warn(message),
      });

      const backend = (this.taskStore as unknown as {
        getAsyncLayer?: () => { backend?: { directSessionUrl?: string | null; directSessionProvenance?: string | null } } | null;
      }).getAsyncLayer?.()?.backend;
      if (!backend) {
        runtimeLog.debug("dispatch-wake: no async backend descriptor; local wakes only");
        return;
      }
      const started = await startDispatchWakeListener({
        target: backend,
        projectId: wakeProjectId,
        // A remote delivery is republished into the LOCAL signal (never back onto the transport),
        // so it reaches exactly the same coalescing and the same subscriber set as a local wake.
        // Its project id is remapped onto this runtime's subscription key when it names an identity
        // this runtime answers to; a foreign project keeps its own id and stays filtered out.
        onWake: (event) => signal.publish({
          ...event,
          projectId: resolveRemoteWakeProjectId(event.projectId, {
            wakeProjectId,
            aliases: [projectId],
          }),
          remote: true,
        }),
        onCatchUp: (origin) => {
          // The disconnected window delivered nothing, so re-read authoritatively.
          runtimeLog.debug(`dispatch-wake catch-up (${origin})`);
          this.triageProcessor?.requestImmediatePoll();
          void this.scheduler?.schedule();
          this.kickWorkflowContinuationProcessor();
        },
        warn: (message) => runtimeLog.warn(message),
      });
      if ("degraded" in started) {
        runtimeLog.warn(
          `dispatch-wake cross-process transport degraded (${started.degraded}) — durable rows and periodic recovery remain authoritative`,
        );
        /*
        FNXC:EventDrivenDispatch 2026-09-18-00:40:
        FN-519 — a degraded transport must be NAMED, not silent. Without this row, a cross-process
        write whose wake never arrives is indistinguishable from an engine that simply did not look,
        and the operator sees only the periodic backstop's latency with no explanation.
        */
        this.dispatchLatency?.record({
          wakeOrigin: "periodic-backstop",
          phase: "admission",
          outcome: "no-candidate",
          reasonCode: "transport-degraded",
        });
        return;
      }
      this.dispatchWakeListener = started;
    } catch (error) {
      // A wake is advisory: failing to install one must never fail runtime startup.
      runtimeLog.warn(
        `dispatch-wake wiring failed (${error instanceof Error ? error.message : String(error)}) — periodic recovery remains authoritative`,
      );
    }
  }

  /** Release every dispatch-wake subscription, the store installation, and the LISTEN session. */
  private async stopDispatchWakes(): Promise<void> {
    try {
      this.dispatchWakeWiring?.dispose();
    } catch { /* disposer isolation lives in the wiring */ }
    this.dispatchWakeWiring = undefined;
    try {
      this.unsetDispatchWakeSignal?.();
    } catch { /* identity-guarded: never detaches a successor's signal */ }
    this.unsetDispatchWakeSignal = undefined;
    try {
      this.dispatchWakeSignal?.dispose();
    } catch { /* ignore */ }
    this.dispatchWakeSignal = undefined;
    this.dispatchLatency = undefined;
    const listener = this.dispatchWakeListener;
    this.dispatchWakeListener = undefined;
    // A leaked LISTEN session is a permanent connection held for a dead runtime.
    await listener?.dispose().catch(() => undefined);
  }

  private kickWorkflowContinuationProcessor(): void {
    queueMicrotask(() => {
      void this.drainWorkflowContinuations().catch((error) => {
        runtimeLog.error("Workflow continuation processor failed:", error);
      });
    });
  }

  /**
   * FNXC:WorkflowScheduling 2026-07-21-12:20:
   * A single runtime drain owns selection at a time. Concurrent wakeups collapse
   * behind this guard and the recurring processor supplies the next bounded pass.
   *
   * FNXC:WorkflowScheduling 2026-09-09-23:18:
   * A wake published while a drain is unwinding must remain pending and start one
   * follow-up pass after ownership clears. Dropping that edge makes a continuation
   * returned to runnable during dispatch settlement wait for the periodic timer.
   *
   * The pass itself lives in `drainDuePlanningContinuations` (see its header for
   * the FN-8470/FN-8471 orphan rationale and the deferral); this method is the
   * runtime-lifecycle wrapper — re-entry guard, active-status check, and the
   * adapters that bind the pass to this runtime's store and executor.
   */
  /** Mark progress only when this pass still owns the continuation-drain state. */
  private markWorkflowContinuationDrainProgress(generation: number, phase: string): void {
    if (this.workflowContinuationDrainGeneration !== generation) return;
    this.workflowContinuationDrainProgressAt = Date.now();
    this.workflowContinuationDrainPhase = phase;
    /*
    FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
    The same measurement, published to the one reader that cannot reach this private field. A release
    surface refusing a card has to say whether the row it left armed will actually run, and that is
    true exactly when this pump is running — so the pump reports into
    `workflows/continuation-drain-progress.ts` rather than the seam guessing.
    */
    notePlanningContinuationDrainProgress(this.workflowContinuationDrainProgressAt);
  }

  /*
  FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593):
  This pump is deliberately NOT migrated onto the shared `SingleFlightGuard`/`runGuardedPass` pair, and it
  is not an exception that was missed. It already had, and still has, the three properties the other four
  pumps were given in this change — a generation-owned release (the `finally` clears the marker only when
  `workflowContinuationDrainGeneration` still matches the pass that claimed it), a fuse measured against
  PROGRESS STALeness rather than elapsed-since-claim, and a named phase in its watchdog sentence. It is the
  implementation the shared guard was written to match, which is why `pump-deadline.ts` cites it.

  The one property it does not have is Design lock A: a force-open here supersedes ownership without
  revoking the old pass's write authority, and its `defer`/`dispatch`/`cancel-orphan` adapters would each
  need their own fence token to close that. That is a behaviour change to a pump whose release invariant,
  deferral causes, and FN-519 phase-sequence tolerance are all pinned by tests, so it is left as named
  follow-up work rather than folded into this change — see the RUFU-593 subsection of
  `docs/architecture.md`.
  */

  private async drainWorkflowContinuations(): Promise<void> {
    if (this.status !== "active") return;
    if (this.workflowContinuationDrainActive) {
      this.workflowContinuationDrainPending = true;
      /*
      FNXC:PumpWatchdog 2026-09-15-15:14:
      A claimed re-entry guard must release on every exit path: issue #3617's pause short-circuit
      escaped before its finally, leaving the pump to advance only through watchdog force-opens.
      Under event-loop starvation a pass may exceed the threshold while advancing, so measure stalled
      progress and name its last phase. Force-open supersedes but cannot cancel the old pass; every
      progress write is generation-owned so late marks cannot disarm a successor's watchdog.
      */
      const now = Date.now();
      const progressAt = this.workflowContinuationDrainProgressAt || this.workflowContinuationDrainSince;
      const stalledMs = progressAt > 0 ? now - progressAt : 0;
      if (stalledMs < CONTINUATION_DRAIN_STALL_MS) return;
      const inFlightMs = this.workflowContinuationDrainSince > 0 ? now - this.workflowContinuationDrainSince : 0;
      runtimeLog.warn(`continuation-drain watchdog: previous drain still marked in-flight after ${Math.round(inFlightMs / 1000)}s — forcing the guard open (stalled ${Math.round(stalledMs / 1000)}s; last phase: ${this.workflowContinuationDrainPhase})`);
    }
    this.workflowContinuationDrainActive = true;
    this.workflowContinuationDrainPending = false;
    this.workflowContinuationDrainSince = Date.now();
    const drainGeneration = ++this.workflowContinuationDrainGeneration;
    this.markWorkflowContinuationDrainProgress(drainGeneration, "claimed");
    try {
      /*
      FNXC:EnginePause 2026-08-01-00:20:
      A pause-suspended run persists a runnable continuation (same mechanism as capacity). Without
      this gate the drain would re-dispatch it on the next tick and the graph would bounce
      suspend→dispatch→suspend forever while paused — and worse, dispatch genuinely new work under
      Stop AI Engine. Settings are re-read here (not event-driven) for the same reason as the
      boundary probe: the pause must bind even if `settings:updated` never reaches this instance.
      */
      try {
        const settings = await this.taskStore.getSettings();
        this.markWorkflowContinuationDrainProgress(drainGeneration, "settings");
        if (settings.globalPause === true || settings.enginePaused === true) return;
      } catch {
        /* unreadable settings: proceed as before rather than wedging the pump */
      }
      /*
      FNXC:HumanMergeApproval 2026-09-17-22:32:
      FN-514 P0 remediation — make a parked delivery hold runnable again once its operator decision
      moved, BEFORE the due pass selects. The drain claims only runnable/retrying rows, so without
      this a persisted « Merger » / « Créer PR » / « Refuser » would never be executed. Best-effort:
      a failure here leaves the durable decision intact for the next tick.
      */
      await releaseHumanMergeApprovalHolds(this.taskStore).catch(() => []);
      this.markWorkflowContinuationDrainProgress(drainGeneration, "human-merge-holds");
      const isPlannerLive = (taskId: string) => isTaskPlanningOrExecutionLive(taskId, {
        activeSessionRegistry: { pathsForTask: () => [], isPathActive: () => false },
        executingTaskLock: { has: () => false },
        isTaskActive: () => false,
        getPlanningTaskIds: () => this.triageProcessor?.getPlanningTaskIds() ?? new Set<string>(),
      });
      const dispatch = createPlanningContinuationDispatcher({
        store: this.taskStore,
        projectId: this.taskStore.getRootDir(),
        execute: (task) => this.executor.execute(task),
        isPlannerLive,
        /* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): the fence reads this engine's node cap. */
        resolveNodePlanningCap: () => this.resolveOwnNodePlanningCap(),
        kick: () => this.kickWorkflowContinuationProcessor(),
        onError: (_task, item, error) => {
          runtimeLog.error(`Workflow continuation ${item.id} failed:`, error);
        },
      });
      await drainDuePlanningContinuations({
        listDue: async () => {
          /*
          FNXC:MergeNodeReArm 2026-11-21-11:01 (RUFU-834):
          This filter stays `runnable`/`retrying` and that is not an oversight: `failed` is a verdict, not a
          queue position, so letting the pump claim terminal rows would let any dispatcher re-run a node the
          graph already decided against, with no evidence and no budget. What makes `failed` survivable is a
          named owner instead: `attemptMergeRearm` (executor/merge-rearm.ts, RUFU-834) proves the card still
          owns an unlanded delivery, spends its own per-episode budget, and installs a row IN THIS CLAIM SET
          (`retrying` + due-gated `retryAfter`), so the re-entry reaches the pump through the front door.
          RUFU-308's `execution-rearm` is the same construction for the WIP `step-execute` frontier.
          */
          const items = await this.taskStore.listDueWorkflowWorkItems({
            kinds: ["task"], states: ["runnable", "retrying"], limit: DUE_PLANNING_CONTINUATION_BATCH_LIMIT,
            /*
            FNXC:SlaveNodeScopeDrain 2026-12-14-08:16:
            A SLAVE drain enumerates ONLY the continuations of cards routed to its own node, so a slave's
            single-card queue is no longer starved by the project-wide due crowd. Measured 2026-12-14:
            wh-01 (slave) held exactly one routed card (RUFU-1392) yet this drain enumerated the whole
            project's ~92-item due set; that card ranked 65, outside the 20-wide FIFO batch, so its
            plan-review continuation was never claimed and the card sat in `todo` for 5 h. Scoping makes
            wh-01 see its own card at rank 1 and claim it. The MASTER (full engine, `slaveMode === false`)
            keeps the unscoped project-wide poll, so it still advances every card as the coordinator.
            `isTaskRoutedToThisNode` semantics: an unrouted task (no node_id) is never the slave's.
            */
            ...(this.slaveMode && this.localNodeId ? { nodeId: this.localNodeId } : {}),
          });
          this.markWorkflowContinuationDrainProgress(drainGeneration, "list-due");
          return items;
        },
        getTask: (taskId) => {
          this.markWorkflowContinuationDrainProgress(drainGeneration, "get-task");
          return Promise.resolve(this.taskStore.getTask(taskId));
        },
        resolveTerminalColumns: async (taskId) => {
          const lifecycle = await resolveTaskLifecycleColumns(this.taskStore, taskId);
          return new Set([lifecycle?.complete ?? "done", "done"]);
        },
        isPlannerLive,
        cancelOrphan: (item, reason) => {
          this.markWorkflowContinuationDrainProgress(drainGeneration, "cancel-orphan");
          return this.cancelOrphanedWorkflowWorkItem(item, reason);
        },
        defer: (deferral) => {
          this.markWorkflowContinuationDrainProgress(drainGeneration, "defer");
          /*
          FNXC:EventDrivenDispatch 2026-09-18-00:40:
          FN-519 — a deferral IS a wait the operator can see, so record its named cause. Fire and
          forget: the recorder never awaits its sink, so telemetry cannot delay the drain.
          */
          const reason = (deferral as { reason?: string }).reason;
          this.dispatchLatency?.record({
            taskId: (deferral as { taskId?: string }).taskId,
            wakeOrigin: "local-publication",
            phase: "admission",
            outcome: "refused",
            ...(reason === "awaiting-approval" || reason === "paused" || reason === "planner-live"
              ? { reasonCode: reason } as const
              : {}),
          });
          return this.deferParkedWorkflowWorkItem(deferral);
        },
        dispatch: (task, item) => {
          this.markWorkflowContinuationDrainProgress(drainGeneration, "dispatch");
          return dispatch(task, item);
        },
        nowMs: () => Date.now(),
        warn: (message) => runtimeLog.warn(message),
        accounting: this.planningContinuationAccounting,
        windowLimit: DUE_PLANNING_CONTINUATION_BATCH_LIMIT,
      });
    } finally {
      if (this.workflowContinuationDrainGeneration === drainGeneration) {
        this.workflowContinuationDrainActive = false;
        this.workflowContinuationDrainSince = 0;
        this.workflowContinuationDrainProgressAt = 0;
        this.workflowContinuationDrainPhase = "idle";
        if (this.workflowContinuationDrainPending) {
          this.workflowContinuationDrainPending = false;
          this.kickWorkflowContinuationProcessor();
        }
      }
    }
  }

  /**
   * FNXC:PlanApprovalHold 2026-07-27-21:30 (U7, PR #2491 review — greptile P1):
   * Push an operator-parked item's `retryAfter` forward so it leaves the due
   * window. State stays `runnable` on purpose (see
   * `PARKED_CONTINUATION_DEFER_MS`).
   *
   * Fail-soft: if the write loses, the item simply stays due and is re-skipped
   * next pass — exactly the pre-deferral behavior — so a store hiccup degrades to
   * the old starvation risk rather than dropping the card's continuation.
   */
  private async deferParkedWorkflowWorkItem(
    deferral: { itemId: string; expectedState: WorkflowWorkItemState; retryAfter: string },
  ): Promise<void> {
    if (typeof this.taskStore.transitionWorkflowWorkItem !== "function") return;
    try {
      // `expectedState` makes this a compare-and-set: if another node claimed or
      // terminalized the item since the due poll, the store returns it untouched.
      await this.taskStore.transitionWorkflowWorkItem(deferral.itemId, deferral.expectedState, {
        expectedState: deferral.expectedState,
        retryAfter: deferral.retryAfter,
      });
    } catch (error) {
      runtimeLog.warn(
        `Failed to defer parked workflow work item ${deferral.itemId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * FNXC:WorkflowScheduling 2026-07-21-22:31:
   * Terminalize a due work item whose task can no longer host graph work so the
   * FIFO due poll no longer revisits it every 2s. Fail-soft: a transition race
   * must not abort the rest of the drain.
   */
  private async cancelOrphanedWorkflowWorkItem(
    item: WorkflowWorkItem,
    reason: "task-not-found" | "task-terminal",
  ): Promise<void> {
    if (typeof this.taskStore.transitionWorkflowWorkItem !== "function") return;
    try {
      await this.taskStore.transitionWorkflowWorkItem(item.id, "cancelled", {
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: `orphaned-continuation:${reason}`,
        blockedReason: reason,
      });
      runtimeLog.log(
        `Cancelled orphaned workflow work item ${item.id} (task=${item.taskId}, node=${item.nodeId}, reason=${reason})`,
      );
    } catch (error) {
      runtimeLog.warn(
        `Failed to cancel orphaned workflow work item ${item.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Execute a heartbeat run for an agent.
   *
   * Delegates to HeartbeatMonitor.executeHeartbeat().
   * Throws if the runtime is not active or the heartbeat monitor is not initialized.
   *
   * @param agentId - The agent ID to execute a heartbeat for
   * @param source - What triggered this heartbeat
   * @param options - Optional task ID override and trigger detail
   * @returns The completed heartbeat run
   */
  async executeHeartbeat(
    agentId: string,
    source: HeartbeatInvocationSource,
    options?: { taskId?: string; triggerDetail?: string; contextSnapshot?: Record<string, unknown> }
  ): Promise<AgentHeartbeatRun | null> {
    if (this.status !== "active") {
      throw new Error(`Cannot execute heartbeat: runtime status is ${this.status}`);
    }
    if (!this.heartbeatMonitor) {
      return null;
    }

    runtimeLog.log(`Executing heartbeat for agent ${agentId} (source=${source})`);
    const result = await this.heartbeatMonitor.executeHeartbeat({
      agentId,
      source,
      ...options,
    });
    runtimeLog.log(`Heartbeat completed for agent ${agentId}`);
    return result;
  }

  /**
   * Set the StuckTaskDetector for this runtime.
   */
  setStuckTaskDetector(detector: StuckTaskDetector): void {
    this.stuckTaskDetector = detector;
  }

  /**
   * Settle the continuation a stuck kill just orphaned, through the self-healing sweep's OWN authority.
   *
   * FNXC:StrandedContinuationReclaim 2026-11-28-09:05 (RUFU-616 Step 5):
   * A stuck kill disposes a session and leaves the `running` claim it was holding. The runtime's `onStuck`
   * listener is the only place that knows both halves -- the kill that happened and the manager that can
   * settle the row -- so it hands the card id here. The settle is fire-and-forget and failure-swallowing
   * by design: it is a cadence improvement on top of the maintenance pass, never a precondition of the
   * kill, and a manager that is absent (runtime still starting) or rejecting must leave the kill intact.
   * No new reclaim policy lives here: `settleStrandedContinuationsForTask` re-enters the sweep's existing
   * guard order, compare-and-set and deferral ladder.
   */
  settleStrandedClaimAfterStuckKill(taskId: string): void {
    const manager = this.selfHealingManager as Pick<SelfHealingManager, "settleStrandedContinuationsForTask"> | undefined;
    if (!manager) return;
    try {
      void Promise.resolve(manager.settleStrandedContinuationsForTask(taskId)).catch((settleError) => {
        runtimeLog.warn(
          `Stranded-continuation settle after stuck kill of ${taskId} failed: ${settleError instanceof Error ? settleError.message : String(settleError)}`,
        );
      });
    } catch (settleError) {
      // A store without the reader answers synchronously; the kill must not inherit that failure.
      runtimeLog.warn(
        `Stranded-continuation settle after stuck kill of ${taskId} threw: ${settleError instanceof Error ? settleError.message : String(settleError)}`,
      );
    }
  }

  /**
   * Set the UsageLimitPauser for this runtime.
   */
  setUsageLimitPauser(pauser: UsageLimitPauser): void {
    this.usageLimitPauser = pauser;
    pauser.setCredentialRotator(this.credentialRotator);
  }

  /**
   * Set up event forwarding from TaskStore to runtime listeners
   * for task:created, task:moved, task:updated, and task:deleted.
   */
  private setupEventForwarding(): void {
    /*
    FNXC:Workspace 2026-08-15-05:28:
    publishSettingsUpdated reconciles workspace.json before this event, so only a payload with a
    real boolean transition may invalidate the executor's per-host cache. Failed/corrected toggles
    deliberately retain their valid cache rather than resolving a mode the store disowned.
    */
    this.taskStore.on("settings:updated", ({ settings, previous }: { settings: { workspaceMode?: boolean }; previous: { workspaceMode?: boolean } }) => {
      if ((settings.workspaceMode === true) !== (previous.workspaceMode === true)) {
        this.executor?.invalidateWorkspaceConfig();
      }
    });

    // Forward task:created events
    this.taskStore.on("task:created", (task: Task) => {
      this.recordActivity();
      this.emit("task:created", task);
    });

    // Forward task:moved events
    this.taskStore.on("task:moved", (data: { task: Task; from: string; to: string }) => {
      this.recordActivity();
      /*
      FNXC:TaskDetailPlannerChatRetention 2026-06-30-18:45:
      In-process task archival is the retention cutoff for task-local planner chats. Keep interacted planner chats when tasks reach done, but delete exact task-planner sessions on archive through ChatStore so normal conversations and other tasks remain untouched.

      FNXC:WorkflowLifecycleColumns 2026-08-02-15:50 (fleet):
      ARCHIVAL IS THE CUTOFF, and on a renamed board the literal never matched — so task-planner chats were
      never deleted on archive. That is the quiet direction of this defect class: nothing breaks, data that
      should have been cleaned up simply accumulates, and the only symptom is storage growth nobody attributes
      to a column name.

      The resolution is async and this is a sync event handler, so the branch moves inside a `void (async …)`
      — the deletion was already fire-and-forget (`void this.chatStore?.…`), so nothing about the handler's
      timing contract changes. `data.to` is still accepted when it equals the legacy `archived`, because a row
      moved into a column the workflow no longer declares is still archived.
      */
      void (async () => {
        const archivedLifecycle = await resolveTaskLifecycleColumns(this.taskStore, data.task.id)
          .catch(() => undefined);
        const archivedColumn = archivedLifecycle?.archived ?? "archived";
        /* Resolved archive lane UNION the legacy id — the guard already accepted either. */
        const archivedLanes = new Set<string>([archivedColumn, ...LEGACY_ARCHIVE_LANES]);
        if (!archivedLanes.has(data.to)) return;
        const plannerAgentId = `${TASK_PLANNER_CHAT_AGENT_ID_PREFIX}${data.task.id}`;
        try {
          /*
          FNXC:RUFU125BulkArchiveSync 2026-08-19-06:07:
          RUFU-125: snapshot the doomed local session ids BEFORE the local bulk delete, scoped to
          this runtime's project. The read is fail-open: a listSessions failure degrades to an
          empty list and must never prevent the local delete below. chatStore optional — an
          undefined chatStore means no chat calls at all (pre-RUFU-125 behavior preserved).
          */
          const doomed = (await this.chatStore?.listSessions({
            agentId: plannerAgentId,
            projectId: this.config.projectId,
          }).catch(() => [])) ?? [];
          const deletedCount = await this.chatStore?.deleteSessionsForAgentId(plannerAgentId, {
            projectId: this.config.projectId,
          });
          if ((deletedCount ?? 0) === 0 || doomed.length === 0) return;
          /*
          FNXC:RUFU125BulkArchiveSync 2026-08-19-06:07:
          RUFU-125: the bulk local delete above bypasses the per-session DELETE route RUFU-121
          hooks, so soft-delete the matching Stash rows in a SEPARATE fire-and-forget IIFE — a
          Stash stall can never delay local archival bookkeeping, and the forwarded task:moved
          runtime event (emitted after this chain is SCHEDULED, below) is unaffected either way.
          Mirrors the RUFU-121 route sync (skip-guards, url fallback, never-throws): a skip is
          debug-logged with its reason, and a partial window match (matched < doomed.length) is
          debug-logged as a window miss with matched/total + truncated (the bounded lookback's
          documented residual — rows older than 10 × 200 recent rows remain in Stash).
          */
          void (async () => {
            try {
              const summary = await bulkDeleteStashChatSessions(this.taskStore, doomed.map((s) => s.id));
              if (summary.skipped) {
                runtimeLog.debug(
                  `[RUFU-125] stash bulk sync skipped on archive task=${data.task.id} reason=${summary.skipReason}`,
                );
                return;
              }
              if (summary.result.matched < doomed.length) {
                const r = summary.result;
                runtimeLog.debug(
                  `[RUFU-125] stash bulk sync window miss task=${data.task.id} matched=${r.matched}/${doomed.length} deleted=${r.deleted} truncated=${r.truncated} pagesScanned=${r.pagesScanned}`,
                );
              }
            } catch (err: unknown) {
              // bulkDeleteStashChatSessions never throws by core contract; this is the
              // never-reject safety net for any future regression.
              runtimeLog.warn(
                `[RUFU-125] stash bulk sync failed task=${data.task.id} (best-effort, non-blocking): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          })();
        } catch (err: unknown) {
          // Unexpected failure in the archival chain (e.g. the local delete throwing):
          // warn, never reject the task:moved chain.
          runtimeLog.warn(
            `[RUFU-125] archive chat cleanup failed task=${data.task.id} (non-blocking): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      })();
      this.emit("task:moved", data);
    });

    // Forward task:updated events
    this.taskStore.on("task:updated", (task: Task) => {
      this.recordActivity();
      if (task.status === "awaiting-approval") {
        this.approvalHeldTaskIds.add(task.id);
        this.approvalReleasedTaskIds.delete(task.id);
      } else if (
        !task.status
        && !task.paused
        && !task.userPaused
        && (
          this.approvalHeldTaskIds.delete(task.id)
          || (
            (Boolean(task.approvedPlanFingerprint) || task.workflowStepResults?.some(isPlanReviewSatisfied) === true)
            && !this.approvalReleasedTaskIds.has(task.id)
          )
        )
      ) {
        this.approvalReleasedTaskIds.add(task.id);
        void wakeApprovedPlanningContinuations({
          taskId: task.id,
          list: (taskId) => this.taskStore.listWorkflowWorkItemsForTask(taskId),
          transition: (itemId, state, patch) => this.taskStore.transitionWorkflowWorkItem(itemId, state, patch),
          kick: () => this.kickWorkflowContinuationProcessor(),
          warn: (message) => runtimeLog.warn(message),
        });
      }
      this.emit("task:updated", task);
    });

    /*
    FNXC:CrossProcessDeleteObservation 2026-08-01-12:02:
    Preserve observed outbox provenance through the runtime bridge. Downstream project and IPC
    bridges must distinguish cross-process deletion delivery without re-running writer effects.
    */
    this.taskStore.on("task:deleted", (task: Task, meta?: { githubIssueAction?: GithubIssueAction; observed?: boolean; outboxEventId?: string }) => {
      this.recordActivity();
      this.approvalHeldTaskIds.delete(task.id);
      this.approvalReleasedTaskIds.delete(task.id);
      this.emit("task:deleted", task, meta);
    });

    runtimeLog.log("Event forwarding setup complete");
  }

  /**
   * Update status and emit health-changed event.
   */
  private setStatus(newStatus: RuntimeStatus): void {
    const previous = this.status;
    this.status = newStatus;

    if (previous !== newStatus) {
      this.emit("health-changed", { status: newStatus, previous });
    }
  }

  /**
   * Record activity timestamp.
   */
  private recordActivity(): void {
    this.lastActivityAt = new Date().toISOString();
  }

  /*
  FNXC:CapacityModel 2026-07-28-23:30 (drop the cross-project cap — settings half):
  `getGlobalConcurrencyLimit` is DELETED. Its only caller was the global semaphore
  construction removed in the enforcement half, so it has been reading a limit
  nothing consults. Capacity is two numbers per project.
  */

  /**
   * Record task completion in CentralCore.
   */
  private async recordTaskCompletion(_taskId: string, success: boolean): Promise<void> {
    try {
      // Estimate duration (simplified - in reality, we'd track start time)
      const durationMs = 0; // Placeholder
      await this.centralCore.recordTaskCompletion(this.config.projectId, durationMs, success);
    } catch (error) {
      // Non-fatal: logging is best-effort
      runtimeLog.warn(`Failed to record task completion: ${error}`);
    }
  }
}
