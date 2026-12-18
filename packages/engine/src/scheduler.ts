import { activeSessionRegistry, executingTaskLock } from "./agents/active-session-registry.js";
import {
  getCurrentRepo,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  isWorkflowPrincipalEligible,
  computeBlockerFanoutMap,
  compareTasksByQueueOrder,
  fileScopeLeaseBlocksCandidate,
  isAppendOnlyRegisterOnlyMatch,
  isSharedBarrelOnlyMatch,
  fileScopeLeaseScopeFingerprint,
  normalizeOverlapScopeForTask,
  taskHoldsUnmergedCheckout,
  HIGH_FANOUT_BLOCKER_TODO_THRESHOLD,
  nonExecutableDuplicateRedirectReason,
  isPlanReviewSatisfied,
  type TaskStore,
  type Task,
  type MissionStore,
  type AsyncMissionStore,
  type MissionFeature,
  type PrInfo,
  type AgentStore,
  type Settings,
  type FileScopeLeaseClassification,
  type CheckoutEmptinessProofMap,
} from "@fusion/core";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  dropPreHeldExecutorSlot,
  projectAdmissionCoordinator,
  persistedTopLevelAgentTaskIdsFromStore,
  persistedWorktreeHolderTaskIdsFromStore,
  recoverIdleSemaphoreLeakCandidate,
  registerPreHeldExecutorSlot,
  resolveAgentCapacityLimit,
  compareAdmissionCandidates,
  type AdmissionCandidate,
  type AgentSemaphore,
  type CapacityEmptinessProof,
} from "./concurrency/concurrency.js";
import { planTaskWorktreePath, resolveTaskWorkingBranch } from "./worktree/worktree-names.js";
import {
  claimEmptinessCadenceWindow,
  dominantEmptinessReprovenReason,
  EMPTINESS_CADENCE_AUDIT_TARGET,
  invalidateEmptinessProofsForTask,
  proveDormantCheckoutEmptiness,
  readCheckoutEmptinessCadenceCounters,
} from "./worktree/checkout-emptiness.js";
import { schedulerLog } from "./logger.js";
import { ExecuteHandoffLedger } from "./scheduler/execute-handoffs.js";
import { emitBoundedRunAudit } from "./util/emit-bounded-run-audit.js";
import { createRepeatSuppressedLog } from "./util/repeat-suppressed-log.js";
import { listTasksAcrossColumns } from "./util/merged-column-read.js";
import { type PrMonitor, type PrComment } from "./merge/pr-monitor.js";
import { reconcileMissionState, type MissionReconcileSource } from "./missions/mission-state-reconcile.js";
import { resolveDedicatedPlannerColumnsForTask } from "./planner-lane-resolution.js";
import { evaluateSpecStaleness, getPromptPath } from "./execution/spec-staleness.js";
import { resolveEffectiveNode, type EffectiveNode } from "./project/effective-node.js";
import { applyUnavailableNodePolicy, decideOwningNodeHandoff } from "./project/node-routing-policy.js";
import type { NodeDispatchValidationResult } from "./project/node-dispatch-validation.js";
import type { MeshLeaseManager } from "./project/mesh-lease-manager.js";
import type { AutoClaimSnapshotManager } from "./scheduling/auto-claim-snapshot.js";
import { StaleTaskReporter } from "./healing/stale-task-reporter.js";
import { BacklogPressureReporter } from "./scheduling/backlog-pressure-reporter.js";
import { UnlinkedMissionsAdvisoryReporter } from "./missions/unlinked-missions-advisory-reporter.js";
import { createRunAuditor, generateSyntheticRunId } from "./util/run-audit.js";
import type { TaskListReadField, TaskMoveLanes } from "@fusion/core";
import { resolveProjectColumnsForRoles, resolveWorkflowIrForTask, resolveWorkflowIrById, resolveColumnFlags, resolveWorktreeCapacityLimit, resolveMaxConcurrentSetting, resolveLifecycleColumns, isWipColumnRole, isReviewColumnRole, isCompleteColumnRole, isTerminalColumnRole, columnsWithFlag, prefetchWorkflowSelections } from "@fusion/core";
import type { WorkflowIr, WorkflowIrV2, WorkflowSelectionCache } from "@fusion/core";
import type { ColumnRoleTraitFlags } from "@fusion/core";

import { checkAndRecordUnplannedExecutionBlock, runHoldReleaseSweep, isUnplannedForExecution, SWEEP_READ_FIELDS, type SlotReservation, type HoldReleasePass, refuseReservation } from "./execution/hold-release.js";
import { evaluateParkedAgentTaskLink } from "./agents/task-agent-sync.js";
import { decideMissionSymbolAdmission, resolveMissionFeatureForTask } from "./missions/mission-symbol-admission.js";
import { computeRecoveryDecision, formatDelay, MAX_RECOVERY_RETRIES } from "./healing/recovery-policy.js";
import { createSingleFlightGuard, GuardSupersededError, type GuardFence, type GuardHandle } from "./util/single-flight-guard.js";
import { runGuardedPass } from "./util/pump-deadline.js";

const SYMBOL_LOCK_LEASE_MS = 10 * 60_000;
type TaskUpdatePatch = Parameters<TaskStore["updateTask"]>[1];

/*
FNXC:WorkflowScheduling 2026-07-15-12:55:
Every dispatch pass resolves a routing node, so logging each resolution at info level reprinted `routed to node=local (source=local)` for every task on every poll and buried real scheduler events in the TUI log pane.
Local routing is the default nobody needs told about: it is debug-only (`FUSION_DEBUG=scheduler`). Remote routing stays at info because it explains where work actually went and is what an operator reaches for when a task runs on the wrong host.
*/
function logTaskRouting(taskId: string, node: EffectiveNode): void {
  const message = `Task ${taskId} routed to node=${node.nodeId ?? "local"} (source=${node.source})`;
  if (node.nodeId === undefined) {
    schedulerLog.debug(message);
    return;
  }
  schedulerLog.log(message);
}

/*
FNXC:SchedulerBoardReadShape 2026-11-30-14:22 (RUFU-1207 Step 4):
The scheduler's board read, stated ONCE. Two things happened because it was spelled inline at each call
site, and both cost a full board read:

1. **A duplicate read survived a fork re-base.** `f2db502381` (the `refactor/ruku-940-patchnode`
   re-base merge) resolved the post-sweep re-read by keeping BOTH parents' lines — each parent had exactly
   two `listTasks` calls in `schedule()` (the tick's read and the post-sweep re-read); the merge produced
   three, with the two adjacent ones at the same site and identical option objects. The first result was
   overwritten unread, so every tick paid for a whole extra board read of ~2 600 rows. Measured on the
   board this card starves: the tick performed 4 board reads where its own history performed 2.
2. **The shape could drift between the two sites.** RUFU-615's field audit (no `log` column, no
   projections, no derivation) is the whole reason the tick read costs what it costs; two hand-copied
   literals are two chances for one site to lose `excludeLog` and silently re-attach a projection that the
   audit above proves nothing here consumes.

A factory, not a shared object: `listTasks` treats its options as caller-owned, and a mutable module
constant would let one call's edit become another call's read shape.

FNXC:HoldReleaseSingleBoardRead 2026-11-30-16:40 (RUFU-1207 Step 4 / AC4):
The shape is now the SWEEP's declared field set, and the tick hands those rows to the sweep, so one pass
reads the board ONCE. RUFU-1207's H2 measured the cost of not doing this: on the saturated host the tick
read 984 rows in `slim` shape and `runHoldReleaseSweep` immediately read the same 984 rows again in
`SWEEP_READ_FIELDS`, and that second read was the whole 8.8-18.9 s `prefetch` — `expired()` was already
true at the loop's entry, so the pass printed `scanned=0, released=0` having spent its entire budget on a
read it had already paid for one line earlier.

Why `slim: true` left and `fields: SWEEP_READ_FIELDS` arrived, and why that direction is the safe one:
`slim` re-derives `steps` from each card's `PROMPT.md` (`finalizeSlimListTask`), so slim rows carry a
`steps` value the release decisions have never been computed from. The sweep's veto on `slim` is a veto
on that SHAPE, so the collapse goes the other way: the tick takes the sweep's declared read, which is a
strict SUBSET of a wide row. What the tick gives up is the three wide fields its declared read drops
(`summary`, `comments` + `steeringComments`, `attachments`) and the `steps` re-derivation.

The finite consumer audit that made that admissible (the tick's `tasks` value has exactly five readers,
and `TaskListReadField` is a closed union, so this is a checklist and not a guess):
- `recoverIdleSemaphoreLeak` -> `recoverIdleSemaphoreLeakCandidate` -> `persistedTopLevelAgentSlots`:
  lane, status and pause fields only. No declarable field.
- `renewActiveMissionSymbolLocks`: `id`, `column`, `declaredSymbols`, `missionId`, `sliceId`. Narrow.
- `runHoldReleaseSweepPass` -> `runHoldReleaseSweep`: the declared union itself.
- `revalidateFileScopeLeaseReleases`: `fileScopeLeaseRelease` (not a declarable member, always selected).
- `emitHighOverlapFanoutWarnings` -> `computeBlockerFanoutMap`: `id`, `column`, `blockedBy`,
  `dependencies`. Narrow.
Across those five, the only declarable members read anywhere are `workflowStepResults` and
`sourceMetadata`, and both are IN `SWEEP_READ_FIELDS`. So the union of "what the release decisions need"
and "what the tick's other consumers need" is exactly the set below - no consumer is one `undefined`
away, and `scheduler-board-read-shape.test.ts` proves the identity rather than resting on this list.

`startupMemo: false` and `derive: false` are unchanged and stay load-bearing: this read gates
todo->in-progress graduation, so it must not act on a snapshot an out-of-process writer invalidated, and
nothing here consumes a derived board signal. The declared field set is part of the read-shape and memo
key (`normalizeTaskListReadFields`), so a different declaration can never be served this shape's rows.
*/
function schedulerBoardRead(): Parameters<TaskStore["listTasks"]>[0] {
  return { includeArchived: false, startupMemo: false, derive: false, excludeLog: true, fields: SWEEP_READ_FIELDS };
}

/*
FNXC:TerminalLaneLightRead 2026-12-04-05:59 (RUFU-1311):
The board read is the pass's dominant cost, and most of it is bytes this tick cannot read.
Measured on RunFusion (1 102 live cards) per lane:

  lane          rows   step_results   source_metadata   description   steps
  done           648      8 603 kB         1 607 kB       2 338 kB    506 kB
  todo           441      1 125 kB         1 445 kB       1 890 kB    241 kB
  in-progress      6         61 kB            28 kB          17 kB      4 kB
  in-review        6         54 kB            18 kB          23 kB      3 kB

The complete-role lane carries 82 % of the step-result bytes and 46 % of the description bytes, and the
tick's five consumers read from a terminal row only `id`, `column`, `status` and the pause pair — none of
which is a declarable wide field. So the terminal lanes are read in a declaration that names NOTHING:
every jsonb column the decoder would otherwise parse is dropped for exactly those rows, and the cards
the pass may actually move keep today's declared set.

Two guards, both deliberate:
- A lane is lightened only when it is `complete` and carries no live-work role (`intake`, `hold`,
  `countsTowardWip`, `humanReview`, `mergeOrchestration`, `mergeBlocker`, `gate`). A board that puts one
  of those on the same column as `complete` would otherwise have its
  candidate pool read with the fields the release decisions need removed — the merge of a merged lane
  must not turn the sweep blind.
- A vocabulary that cannot be resolved produces an empty set, and an empty set reproduces today's single
  read byte for byte. A failing lane lookup may cost the optimization, never change a decision.
*/
const TERMINAL_READ_FIELDS: readonly TaskListReadField[] = [];

/**
 * Complete-role lanes that carry no live-work role, or an empty set when the vocabulary is unresolved.
 * Exported for the same reason core exports `resolveLiveTaskRowProjection` (RUFU-615): the claim is about
 * the read the tick actually issues, and a test that recomputes the set locally proves nothing about it.
 */
export async function resolveTerminalLanesForRead(store: TaskStore): Promise<ReadonlySet<string>> {
  /*
  FNXC:TerminalLaneLightRead 2026-12-04-06:12 (RUFU-1311): the readability probe, and why it costs a read.
  `resolveProjectColumnsForRoles` answers an unreadable vocabulary with the LEGACY ids — `complete` →
  `done`. Those ids are a claim about the built-in board, not about this one: a project that renamed a
  live lane to `done` would have its candidate pool read without `workflowStepResults` and
  `sourceMetadata`, i.e. the optimization would change which cards get released rather than what it costs.
  A terminal lane may therefore be derived only from definitions the project actually has, so this asks
  whether the vocabulary is readable BEFORE asking it what the lanes mean. The probe is one read of a
  table this project holds three rows in; the alternative was to reimplement core's resolver locally and
  own its drift, which is the worse trade.
  */
  if (typeof store.listWorkflowDefinitions !== "function") return new Set<string>();
  try {
    await store.listWorkflowDefinitions();
  } catch {
    return new Set<string>();
  }
  const [complete, live] = await Promise.all([
    resolveProjectColumnsForRoles(store, ["complete"]),
    resolveProjectColumnsForRoles(store, [
      "intake",
      "hold",
      "countsTowardWip",
      "humanReview",
      "mergeOrchestration",
      "mergeBlocker",
      "gate",
    ]),
  ]);
  const terminal = new Set<string>();
  for (const columnId of complete) {
    if (!live.has(columnId)) terminal.add(columnId);
  }
  return terminal;
}

/**
 * The tick's board: live lanes in the declared read shape, terminal lanes in the light one.
 * Exported so `scheduler-terminal-lane-light-read.test.ts` can assert the executed read shape.
 */
export async function readSchedulerBoardRows(store: TaskStore): Promise<Task[]> {
  const terminalLanes = await resolveTerminalLanesForRead(store);
  if (terminalLanes.size === 0) return store.listTasks(schedulerBoardRead());
  const lanes = [...terminalLanes];
  const [liveRows, terminalRows] = await Promise.all([
    store.listTasks({ ...schedulerBoardRead(), excludeColumns: lanes }),
    store.listTasks({ ...schedulerBoardRead(), columns: lanes, fields: TERMINAL_READ_FIELDS }),
  ]);
  return [...liveRows, ...terminalRows];
}

function shouldRunWorkflowColumnScheduler(_settings: Settings): boolean {
  /*
  FNXC:WorkflowScheduling 2026-06-22-00:00:
  Workflow columns are the scheduler runtime after cutover. Persisted workflowColumns=false values are stale compatibility data and must not reactivate the legacy todo dispatcher or bypass workflow hold/release gates.
  */
  return true;
}

/**
 * Check whether two sets of file scope paths overlap.
 * Paths overlap if they are identical, or if one is a directory prefix of the other.
 * Glob patterns (ending with `/*`) are treated as directory prefixes.
 *
 * Exported for direct unit testing; used internally by {@link Scheduler}.
 */
export interface FileScopeOverlapMatch {
  path: string;
  blockerPath: string;
}

/*
FNXC:OverlapScheduling 2026-08-27-11:06:
The scheduler's boolean admission predicate and the operator-facing overlap pairs must share one matcher. Returning every sorted, deduplicated match explains an existing blocker without changing whether work is serialized.

FNXC:OverlapScheduling 2026-09-11-22:51:
A matched pair is skipped when both sides name the same canonical package barrel export
(`isSharedBarrelOnlyMatch`): barrel lines are append-only shared traffic, so a shared barrel alone
must never serialize two cards. The exemption is per matched pair — scopes that also share any real
file still produce a match there, and a directory/glob entry covering a barrel (either side a
pattern) still matches through the prefix arms below. One rule here covers every consumer
(admission, dispatch gate, gridlock detector, self-healing reconciliation, overlap report) because
all of them route through this function; core's repair matcher mirrors it via the same shared
predicate since `@fusion/core` cannot import `@fusion/engine`.

FNXC:OverlapScheduling 2026-11-21-11:46 (RUFU-832):
The closing sentence of the note above — "the review-lane lease lifetime ... is intentionally unchanged; pausing
a review card does not release its lease" — is SUPERSEDED. A review-trait column now answers `none` at both
lease classifiers (`classifyFileScopeLease` here, `classifyRepairFileScopeLease` in the store), so the matcher
above can still report a real file match against a review-lane peer while the lease decision declines to
serialize on it. Matching and claiming stay separate questions: this function answers "do these scopes share a
file", the classifier answers "may this holder make someone wait", and only the second one changed.
*/
export function findFileScopeOverlaps(a: string[], b: string[]): FileScopeOverlapMatch[] {
  const matches = new Map<string, FileScopeOverlapMatch>();
  for (const path of a) {
    for (const blockerPath of b) {
      if (!entryPathsOverlap(path, blockerPath)) continue;
      matches.set(`${path}\u0000${blockerPath}`, { path, blockerPath });
    }
  }
  return [...matches.values()].sort((left, right) => left.path.localeCompare(right.path) || left.blockerPath.localeCompare(right.blockerPath));
}

/**
 * The single match rule for ONE path pair, shared by the explaining matcher above and the boolean scan
 * below. It is a function and not duplicated text because the two consumers must never be able to drift:
 * admission would block on a pair the report cannot explain, or the report would explain a pair admission
 * let through. The shared-barrel exemption and every prefix arm stay here.
 */
function entryPathsOverlap(path: string, blockerPath: string): boolean {
  if (isSharedBarrelOnlyMatch(path, blockerPath)) return false;
  /*
  FNXC:OverlapScheduling 2026-12-18-20:05 (RUFU-1150):
  Append-only registration documents (docs/run-audit.md, docs/architecture.md, ...) are the second
  exempt class: two cards appending a row to one shared register never touch the same equivalent code.
  The sibling call below must stay beside the barrel line and consume the SAME core predicate so the
  engine matcher, the executor dispatch gate (which imports `pathsOverlap` from here), gridlock
  detection, self-healing, the overlap report, and core's `repairScopesOverlap` cannot drift.
  */
  if (isAppendOnlyRegisterOnlyMatch(path, blockerPath)) return false;
  const prefixA = path.endsWith("/*") ? path.slice(0, -1) : null;
  const prefixB = blockerPath.endsWith("/*") ? blockerPath.slice(0, -1) : null;
  const cleanA = prefixA ? path.slice(0, -2) : path;
  const cleanB = prefixB ? blockerPath.slice(0, -2) : blockerPath;
  return cleanA === cleanB
    || Boolean(prefixA && blockerPath.startsWith(prefixA))
    || Boolean(prefixB && path.startsWith(prefixB))
    || Boolean(prefixA && prefixB && (prefixA.startsWith(prefixB) || prefixB.startsWith(prefixA)))
    || path === blockerPath;
}

/*
FNXC:CapacitySlotCost 2026-10-16-20:50 (RUFU-698 Step 2):
Boolean overlap test that returns at the FIRST matching pair and allocates nothing. The previous
implementation was `findFileScopeOverlaps(a, b).length > 0`, so every pair of scopes built a Map of
match objects, a NUL-joined key per match, and a locale sort — purely to answer yes/no. Admission calls
this once per candidate per holder (and the gridlock detector and self-healing reconciliation loop over
the same helper), which makes the discarded allocation the cost of the scan.
Consumers that EXPLAIN a blocker keep `findFileScopeOverlaps`, because they need the pairs and their
order; only the boolean consumers were moved here.
*/
export function pathsOverlap(a: string[], b: string[]): boolean {
  for (const path of a) {
    for (const blockerPath of b) {
      if (entryPathsOverlap(path, blockerPath)) return true;
    }
  }
  return false;
}

/**
 * A `Map` that counts its own mutations. A pass derives scan views from the scope registries below and
 * may cache them; the counter is what makes "nothing wrote since the last scan" provable instead of
 * assumed. Every mutator bumps the version, including a `set` that replaces a value under an existing key.
 */
class VersionedScopeMap<K, V> extends Map<K, V> {
  version = 0;
  override set(key: K, value: V): this {
    super.set(key, value);
    this.version += 1;
    return this;
  }
  override delete(key: K): boolean {
    const changed = super.delete(key);
    if (changed) this.version += 1;
    return changed;
  }
  override clear(): void {
    if (this.size > 0) this.version += 1;
    super.clear();
  }
}

function normalizeOverlapPath(path: string): string {
  return path.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

function hasHiddenOverlapPathSegment(path: string): boolean {
  const normalizedPath = normalizeOverlapPath(path);
  if (!normalizedPath) return false;
  return normalizedPath.split("/").some((segment) => segment.startsWith("."));
}

function isIgnoredOverlapPath(path: string, ignorePath: string): boolean {
  const normalizedPath = normalizeOverlapPath(path);
  const normalizedIgnore = normalizeOverlapPath(ignorePath);

  if (normalizedIgnore.endsWith("/*")) {
    const directory = normalizedIgnore.slice(0, -2);
    return normalizedPath === directory || normalizedPath.startsWith(`${directory}/`);
  }

  if (normalizedIgnore.endsWith("/")) {
    const directory = normalizedIgnore.slice(0, -1);
    return normalizedPath === directory || normalizedPath.startsWith(normalizedIgnore);
  }

  return normalizedPath === normalizedIgnore || normalizedPath.startsWith(`${normalizedIgnore}/`);
}

function computeAutoClaimFingerprint(task: Task): string {
  const dependencies = [...(task.dependencies ?? [])].sort().join(",");
  const sortAt = task.columnMovedAt ?? task.createdAt;
  /** FNXC:TaskDispatch 2026-07-19-14:40: `userPaused` is a durable operator stop even when legacy `paused` is false; candidacy caching and every dispatch selector must treat either flag as parked. */
  return [
    task.column,
    task.paused === true ? "1" : "0",
    task.userPaused === true ? "1" : "0",
    task.assignedAgentId ?? "",
    task.checkedOutBy ?? "",
    task.deletedAt ?? "",
    task.overlapBlockedBy ?? "",
    dependencies,
    sortAt,
  ].join("|");
}

export interface FilterOverlapPathsOptions {
  ignoreHiddenOverlapPaths?: boolean;
}

/**
 * Remove scope entries that should not participate in file-overlap serialization.
 *
 * FNXC:OverlapScheduling 2026-06-23-13:09:
 * Hidden dot paths are ignored by default for overlap blockers because task artifacts and hidden/generated metadata such as `.fusion/`, `.changeset/`, `.github/`, `.env`, and nested `.cache/` directories caused false serialization. Operators can set `ignoreHiddenOverlapPaths=false` to restore legacy counting, while explicit `overlapIgnorePaths` keep their exact/directory/glob-prefix semantics in either mode.
 */
export function filterPathsByIgnoreList(
  paths: string[],
  ignorePaths?: string[],
  options: FilterOverlapPathsOptions = {},
): string[] {
  const shouldIgnoreHidden = options.ignoreHiddenOverlapPaths ?? true;
  const normalizedIgnorePaths = (ignorePaths ?? []).map(normalizeOverlapPath).filter(Boolean);

  if (!shouldIgnoreHidden && normalizedIgnorePaths.length === 0) {
    return paths;
  }

  return paths.filter((path) => {
    if (shouldIgnoreHidden && hasHiddenOverlapPathSegment(path)) return false;
    return !normalizedIgnorePaths.some((ignore) => isIgnoredOverlapPath(path, ignore));
  });
}

/*
FNXC:TaskQueueOrder 2026-09-17-12:07:
FN-509: a dormant overlap holder is chosen by the SHARED queue order, so the card that overlap
defers to is the same card admission would start next. The boost scope fields travel with the
candidate because the comparator needs them; without `column`/`columnMovedAt` a boost would be
silently ineffective here while being effective in admission, and the two would pick different
winners on the same pair.
*/
export interface QueuedOverlapCandidate {
  id: string;
  createdAt: string;
  column?: string;
  columnMovedAt?: string;
  queueBoost?: Task["queueBoost"];
  scope: string[];
}

const COORDINATION_SAFE_SCOPE_EXACT = new Set([
  // Literal glob scope entries from PROMPT.md are kept here; concrete
  // `.changeset/<name>.md` files are covered by COORDINATION_SAFE_SCOPE_PREFIXES.
  ".changeset/*.md",
  "scripts/test-all-packages.sh",
]);

const COORDINATION_SAFE_SCOPE_PREFIXES = [
  "docs/",
  ".fusion/tasks/",
  ".changeset/",
];

const DEFAULT_DISPATCH_OSCILLATION_SETTLE_MS = 5_000;

/*
FNXC:SchedulerPassPhase 2026-10-29-20:05 (RUFU-823):
The legs a scheduling pass walks, in order. This exists because the 600 s re-entrance watchdog could
previously only say that a pass was old: with ~20 project schedulers sharing one process, 66 force-open
warnings in three hours named no board and no leg, so the leak could not be attributed even to a lane.
`hold-release-sweep` is deliberately one label — it is the leg whose 10 s budget RUFU-698 measures, and
it subsumes the reservation/dispatch work reached from it.
*/
type SchedulePassPhase =
  | "idle"
  | "board-read"
  | "mission-symbol-locks"
  | "hold-release-sweep"
  | "post-sweep-reread"
  | "advisory-reporters";

/*
FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593):
What a nested seam of a schedule pass needs in order to write anything: the pass's write-authority fence
and its progress clock. REQUIRED, not optional — the parameter is what makes an unfenced call site a
compile error rather than an optional one a runtime surprise, which is the shape Design lock A needs.
`runHoldReleaseSweepPass` is where the scheduler's real mutations live (the `status: "queued"` stamp, the
worktree/file-scope reservation, the symbol-lock acquire, the `admitNext` handoff), so threading this
parameter is what puts the fence on the seams that matter instead of on the ones that are easy to reach.
*/
export interface SchedulePassAuthority {
  /** Refuses a write whose authoring pass has been superseded or abandoned. */
  readonly fence: GuardFence;
  /** Labels the leg this pass is in and keeps its watchdog bound honest. */
  markProgress(phase: SchedulePassPhase): void;
}

/** A pass at or above this wall clock gets one info line; healthy passes stay silent. */
const SLOW_SCHEDULE_PASS_LOG_MS = 30_000;

/**
FNXC:SchedulerPassPhase 2026-10-30-13:58 (RUFU-830): the guard threshold is now read by two consumers —
the force-open decision and the audit row that reports it — so it stops being an inline literal. Kept at
exactly 600_000: widening it would silently reduce how often a stuck pass is reported.
*/
const STUCK_PASS_GUARD_MS = 600_000;

/*
FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593):
The deterministic release for a wedged schedule pass. A pass older than this has its write authority
revoked by whoever claims the guard next, so the successor does not have to wait out the 600 s fuse to
be certain the wedged pass cannot still write.

The number sits above the slow-pass log bound (a pass that finishes in 30 s is normal and stays silent)
and below STUCK_PASS_GUARD_MS, so the fence always pre-empts the fuse and the fuse still covers a pass
that is old but still marking progress. It is a separate constant on purpose: the threshold that decides
"this pass is worth an operator's attention" is not the threshold that decides "this pass may no longer
write", and folding them would re-couple a diagnostic bound to a correctness bound.
*/
const SCHEDULE_PASS_DEADLINE_MS = 420_000;
const DEFAULT_DISPATCH_OSCILLATION_THRESHOLD = 5;
const DEFAULT_DISPATCH_OSCILLATION_WINDOW_MS = 60_000;

function isCoordinationSafeScopeEntry(entry: string): boolean {
  const normalized = normalizeOverlapPath(entry).toLowerCase();
  if (!normalized) return false;
  if (COORDINATION_SAFE_SCOPE_EXACT.has(normalized)) return true;
  return COORDINATION_SAFE_SCOPE_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function isCoordinationSafeScope(scope: string[]): boolean {
  return scope.length === 0 || scope.every((entry) => isCoordinationSafeScopeEntry(entry));
}

function readBooleanMetadataValue(task: Task, key: string): boolean | undefined {
  const metadata = task.sourceMetadata as Record<string, unknown> | undefined;
  const value = metadata?.[key];
  return typeof value === "boolean" ? value : undefined;
}

export function isCoordinationOnlyTask(task: Task, scope: string[]): boolean {
  const explicitNoCommitSignal = task.noCommitsExpected
    ?? readBooleanMetadataValue(task, "noCommitsExpected")
    ?? readBooleanMetadataValue(task, "decisionOnly");
  if (explicitNoCommitSignal !== true) {
    return false;
  }

  return isCoordinationSafeScope(scope);
}

/*
FNXC:WorkflowLifecycleColumns 2026-07-30-19:05 (fleet — scheduler dependency satisfaction):
A dependency's satisfaction is decided on ITS OWN board, because a dependency edge may cross
workflows: the dependent can sit on the default board while the dependency lives on a renamed one.

THE TWO RULES THIS FILE ALREADY HAD, PRESERVED EXACTLY:
  legacy (live)   satisfied = COMPLETE or the REVIEW lane (mergeBlocker/humanReview)
  marker (shadow) satisfied = COMPLETE, else the handoff marker decides

They genuinely differ on the review lane. Narrowing the live rule silently would strand every
dependent of an in-review card.

`columns` is resolved per dependency and passed in by the caller. Omitted (or absent for a given
dependency) → the legacy literals, i.e. exactly today's behaviour, so no unconverted call site
changes meaning and an unresolvable workflow fails soft rather than reading as unsatisfied forever.
*/
export interface DependencySatisfactionColumns {
  /** Complete columns for the dependency's own workflow. */
  terminal: ReadonlySet<string>;
  /** The dependency's own review lane (mergeBlocker ∪ humanReview). */
  review: ReadonlySet<string>;
}

/*
DELIBERATE-LITERAL — the no-metadata fallback, reviewed 2026-07-30-20:40.
Resolved columns win when present; the literal answers only when the caller could not resolve the
dependency's workflow at all. DELETING it does not "finish the conversion" — it makes an
unresolvable workflow read as `terminal.size === 0`, i.e. NEVER satisfied, which blocks every
dependent forever. That is strictly worse than the legacy behaviour it would replace.
*/
function isTerminalDependencyColumn(dep: Task, columns: DependencySatisfactionColumns | undefined): boolean {
  if (columns) return columns.terminal.has(dep.column);
  return dep.column === "done";
}

/* DELIBERATE-LITERAL — same no-metadata fallback as above, reviewed 2026-07-30-20:40. */
function isLegacyDependencySatisfied(dep: Task | undefined, columns?: DependencySatisfactionColumns): boolean {
  if (!dep) return false;
  if (isTerminalDependencyColumn(dep, columns)) return true;
  if (columns) return columns.review.has(dep.column);
  return dep.column === "in-review";
}

function isMarkerDependencySatisfied(
  dep: Task | undefined,
  markerAccepted: boolean,
  columns?: DependencySatisfactionColumns,
): boolean {
  if (!dep) return false;
  if (isTerminalDependencyColumn(dep, columns)) return true;
  return markerAccepted;
}

/**
 * FNXC:WorkflowLifecycleColumns 2026-07-30-19:05:
 * Build the per-dependency column vocabulary for {@link getUnmetSchedulingDependencies}.
 *
 * `cache` is caller-owned for the reason documented on `resolveTaskLifecycleColumns`: a sweep over
 * many dependents spanning three workflows must read three IRs, not one per dependency. The optional
 * `selectionCache` is likewise event-owned, coalescing a task selection read with other lane work in
 * that same event without retaining it beyond the event. A dependency whose workflow cannot be
 * resolved is simply OMITTED from the map, which lands that dependency on the literal fallback rather
 * than on an empty set (an empty set would read as
 * "never satisfied" and block the dependent forever — the expensive direction to be wrong in).
 */
export async function resolveDependencySatisfactionColumns(
  store: Parameters<typeof resolveWorkflowIrForTask>[0],
  dependencies: readonly Task[],
  cache?: Map<string, WorkflowIr>,
  selectionCache?: WorkflowSelectionCache,
): Promise<Map<string, DependencySatisfactionColumns>> {
  const resolved = new Map<string, DependencySatisfactionColumns>();
  const irCache = cache ?? new Map<string, WorkflowIr>();
  for (const dep of dependencies) {
    try {
      const ir = await resolveWorkflowIrForTask(store, dep.id, irCache, selectionCache);
      if (!ir) continue;
      const terminal = new Set(columnsWithFlag(ir, "complete"));
      const review = new Set([...columnsWithFlag(ir, "mergeBlocker"), ...columnsWithFlag(ir, "humanReview")]);
      if (terminal.size === 0 && review.size === 0) continue;
      resolved.set(dep.id, { terminal, review });
    } catch {
      // Unresolvable workflow: leave it unmapped so this dependency keeps the legacy literals.
    }
  }
  return resolved;
}

export function computeShadowLeaseParityState(mergeRequestState: string | null): {
  shadowExecutorLeaseApplied: boolean;
  shadowMergeLockApplied: boolean;
  shadowLeaseApplied: boolean;
} {
  const shadowExecutorLeaseApplied = false;
  const shadowMergeLockApplied = mergeRequestState !== null
    && mergeRequestState !== "succeeded"
    && mergeRequestState !== "cancelled"
    && mergeRequestState !== "exhausted"
    && mergeRequestState !== "manual-required";
  return {
    shadowExecutorLeaseApplied,
    shadowMergeLockApplied,
    shadowLeaseApplied: shadowExecutorLeaseApplied || shadowMergeLockApplied,
  };
}

export interface SchedulingDependencyParityDiff {
  taskId: string;
  dependencyId: string;
  legacySatisfied: boolean;
  markerSatisfied: boolean;
}

export function getUnmetSchedulingDependencies(
  task: Task,
  tasks: Task[],
  options?: {
    markerAcceptedByTaskId?: Map<string, boolean>;
    onParityDiff?: (diff: SchedulingDependencyParityDiff) => void;
    /**
     * Per-dependency resolved column vocabulary from
     * {@link resolveDependencySatisfactionColumns}. Omitted → the legacy literals.
     */
    satisfactionColumnsByTaskId?: Map<string, DependencySatisfactionColumns>;
  },
): string[] {
  return task.dependencies.filter((depId) => {
    const dep = tasks.find((candidate) => candidate.id === depId);
    if (!dep) return false;
    const satisfactionColumns = options?.satisfactionColumnsByTaskId?.get(depId);
    const legacySatisfied = isLegacyDependencySatisfied(dep, satisfactionColumns);
    const markerSatisfied = isMarkerDependencySatisfied(
      dep,
      options?.markerAcceptedByTaskId?.get(depId) === true,
      satisfactionColumns,
    );
    if (options?.onParityDiff && legacySatisfied !== markerSatisfied) {
      options.onParityDiff({
        taskId: task.id,
        dependencyId: depId,
        legacySatisfied,
        markerSatisfied,
      });
    }
    return !legacySatisfied;
  });
}


/*
FNXC:WorkflowLifecycleColumns 2026-07-28-11:35 (U11 conversion):
A task's HOLD and INTAKE columns, resolved from its own workflow.

The scheduler's event handlers all ask a variant of "is this the backlog?" and
answered it with the literal `"todo"`. That silently stops matching for a renamed
workflow, and stops matching for EVERY workflow once U11 deletes `todo` from the
builtins. Most of these failures are LATENCY rather than incorrectness — a wake
that does not fire costs up to one poll interval — which is precisely why they
would go unnoticed.

Resolution is per task because a board spans workflows. Cost matches existing
practice in this file, which already resolves per task at the dispatch-diagnostic
and worktree-capacity sites; these handlers fire per move/update event, not per
card in a sweep.

Fail-soft to the legacy pair: an unresolvable workflow behaves exactly as before
this conversion rather than losing the wake entirely.
*/
/* SYNCHRONOUS on purpose. These run inside `task:moved` / `task:updated`
   listeners; introducing a new `await` before their existing synchronous work
   defers everything after it to a microtask and reorders handlers relative to a
   synchronous emitter. A file split must not change event ordering, so the
   resolution uses the store's sync IR path. */
/*
FNXC:WorkflowResolvedColumns 2026-07-31-10:10 (fleet: scheduler lifecycle roles):
Widened from {hold,intake} to the full role set. The listeners below ask the same "which lane is
this?" question about wip, review and the terminal columns, and answered it with literals — so on
a renamed board PR monitoring never started or stopped, failure bookkeeping never recorded, and
terminal cleanup never ran. None of those error; they simply stop happening. One resolution per
event, reusing the SAME sync path and the SAME fail-soft legacy defaults, so event ordering and
unresolvable-workflow behaviour are both unchanged.
*/
/*
FNXC:WorkflowResolvedColumns 2026-07-31-12:30:
`terminal` is a MEMBERSHIP set, and it is not the same question as `complete`/`archived`.

`resolveLifecycleColumns` answers FIRST MATCH PER ROLE — the right shape for "where should this card
be moved to", the wrong shape for "did this card just reach a finished lane". A workflow may declare
more than one complete-trait column (a merged lane and a shipped lane, say); `to === parked.complete`
sees only the first and silently skips the rest.

Seeded with the legacy ids. For an INCLUSION that is safe in the direction that matters: a superset
makes the reconciliation below run on a move it would otherwise ignore, which costs one extra query
and cannot wrongly withhold work. (Seeding a REFUSAL is the bug — see `node-override-guard.ts`.)

Same sync IR path and same fail-soft legacy default as the single-column answers, so event ordering
and unresolvable-workflow behaviour are unchanged.
*/
/*
FNXC:WorkflowResolvedColumns 2026-07-31-21:00 (fleet):
Overlay emitter-resolved lanes onto the fail-soft defaults. Only fields the emitter actually resolved
are taken, so a partial payload cannot blank a lane back to a wrong answer.
*/
function mergeParkedColumns(
  base: { hold: string; intake: string; wip: string; wipColumns: ReadonlySet<string>; review: string; complete: string; terminal: ReadonlySet<string> },
  lanes: TaskMoveLanes | undefined,
): { hold: string; intake: string; wip: string; wipColumns: ReadonlySet<string>; review: string; complete: string; terminal: ReadonlySet<string> } {
  if (!lanes) return base;
  const complete = lanes.complete ?? base.complete;
  return {
    hold: lanes.hold ?? base.hold,
    intake: lanes.intake ?? base.intake,
    wip: lanes.wip ?? base.wip,
    /*
    FNXC:WorkflowScheduling 2026-08-28-21:24:
    Capacity lanes are a membership question just like terminal lanes. Union the resolved workflow, emitter lane, and legacy fallback so renamed or multi-WIP boards never narrow the set and silently lose the slot-release wake.
    */
    wipColumns: new Set([
      ...base.wipColumns,
      ...(lanes.wip ? [lanes.wip] : []),
      ...LEGACY_PARKED_COLUMNS.wipColumns,
    ]),
    review: lanes.review ?? base.review,
    complete,
    /*
    FNXC:WorkflowResolvedColumns 2026-07-31-11:10 (u12 — the overlay NARROWED a membership set):
    This rebuilt `terminal` from only one Complete id, which is first-match-per-role. It discarded `base.terminal`, which the sync IR
    path had already resolved correctly, and it had no way to express a second complete-trait column
    even when the emitter knew about one.

    Now a UNION of everything either side proved terminal. That is the direction this file already
    argues for at line ~422: a superset makes the reconciliation run on a move it would otherwise
    ignore — one extra query — while a subset silently withholds work from a card that is finished.
    */
    terminal: new Set([...base.terminal, ...(lanes.terminal ?? []), complete]),
  };
}

/*
FNXC:WorkflowResolvedColumns 2026-07-31-06:35 (fleet):
The ASYNC twin. The sync one below cannot answer for a custom workflow in production, so any guard that
can reach this one must.

THE CRITERION IS WHETHER THE ANSWER IS CONSUMED SYNCHRONOUSLY, not whether the enclosing listener is
declared sync — I got that wrong earlier in this program and it cost a revert. The three call sites
converted to this all fail that test: two only feed `schedule()`, which is itself `async`,
fire-and-forget and re-entrance-guarded, and the third already sits below an `await getSettings()`.
Deferring them by a microtask changes nothing observable.

Same fail-soft legacy default as its sync twin, so an unresolvable workflow behaves exactly as before.
*/
const LEGACY_PARKED_COLUMNS = {
  hold: "todo",
  intake: "triage",
  wip: "in-progress",
  wipColumns: new Set(["in-progress"]),
  review: "in-review",
  complete: "done",
  terminal: new Set(["done"]),
};

async function resolveTaskParkedColumns(store: TaskStore, taskId: string, selectionCache?: WorkflowSelectionCache): Promise<{ hold: string; intake: string; wip: string; wipColumns: ReadonlySet<string>; review: string; complete: string; terminal: ReadonlySet<string>; wake: ReadonlySet<string> }> {
  try {
    /*
    FNXC:WorkflowScheduling 2026-08-12-20:00 (RUFU-073):
    Thread the caller's per-tick selectionCache so `resolveWorkflowIrForTask` reads workflow_selection AT
    MOST ONCE per task per scheduler tick, not once per park resolution. `resolveTaskParkedColumns` is
    composed up to ~6x per task per poll/event cycle (merge/unpause/planning/approval/deleted/rollback),
    and without a shared cache each composition was its own Drizzle-build + PostgreSQL select of
    task_workflow_selection (the RUFU-073 query storm: ~232 idx_scan/s nonstop).

    Cache lifecycle honors the FNXC:WorkflowScheduling invariant: PER-CALL/PER-PASS ONLY — the caller
    creates the Map fresh for one tick/event and throws it away, so a selection WRITE by a later pass
    is always observed on the NEXT pass' fresh cache. It is never a global/infinite LRU. A throwing
    selection read is still deliberately not cached (the resolver retries it), and passing no cache
    keeps the old read-per-call behaviour byte-for-byte.
    */
    const ir = await resolveWorkflowIrForTask(store, taskId, undefined, selectionCache);
    const l = resolveLifecycleColumns(ir);
    const complete = l?.complete ?? LEGACY_PARKED_COLUMNS.complete;
    return {
      hold: l?.hold ?? LEGACY_PARKED_COLUMNS.hold,
      intake: l?.intake ?? LEGACY_PARKED_COLUMNS.intake,
      wip: l?.wip ?? LEGACY_PARKED_COLUMNS.wip,
      wipColumns: new Set([
        ...columnsWithFlag(ir, "countsTowardWip"),
        l?.wip ?? LEGACY_PARKED_COLUMNS.wip,
        ...LEGACY_PARKED_COLUMNS.wipColumns,
      ]),
      review: l?.review ?? LEGACY_PARKED_COLUMNS.review,
      complete,
      terminal: new Set([
        ...LEGACY_PARKED_COLUMNS.terminal,
        ...columnsWithFlag(ir, "complete"),
        complete,
      ]),
      /*
      FNXC:WorkflowResolvedColumns 2026-07-31-06:35 (fleet):
      The wake set UNIONS the legacy ids rather than replacing them, and that is load-bearing rather
      than defensive. Post-U11 the default lineage has no `triage` column, so a RESOLVED answer returns
      `intake: "todo"` where the old inert path fell back to `"triage"`. Converting without the union
      therefore NARROWS the set and stops waking cards that sit in a legacy-named lane — caught by
      `scheduler-planning-finished-wake.test.ts` -> "schedules when planning clears in triage".

      A resolved conversion must be a superset of what it replaces, or it is a behaviour change wearing
      a vocabulary change's clothes.
      */
      wake: new Set([l?.hold ?? LEGACY_PARKED_COLUMNS.hold, l?.intake ?? LEGACY_PARKED_COLUMNS.intake, LEGACY_PARKED_COLUMNS.hold, LEGACY_PARKED_COLUMNS.intake]),
    };
  } catch {
    return {
      ...LEGACY_PARKED_COLUMNS,
      wipColumns: new Set(LEGACY_PARKED_COLUMNS.wipColumns),
      terminal: new Set(LEGACY_PARKED_COLUMNS.terminal),
      wake: new Set([LEGACY_PARKED_COLUMNS.hold, LEGACY_PARKED_COLUMNS.intake]),
    };
  }
}

export interface FileScopeLeaseOptions {
  mergeRequestContractShadowEnabled?: boolean;
  handoffAccepted?: boolean;
  schedulingDependencyOptions?: Parameters<typeof getUnmetSchedulingDependencies>[2];
  /** Resolved role answers. Omitted → legacy column-id literals. */
  isWipColumn?: boolean;
  isReviewColumn?: boolean;
  isTerminalColumn?: boolean;
  /**
   * RUFU-200: per-repository proof that this task's retained checkouts hold nothing (`empty`),
   * `occupied` of work, or could not be proven (`unknown`). Consumed by the DORMANT branch only.
   * Absent ⇒ today's behavior: a retained checkout is a holder.
   */
  checkoutEmptiness?: CheckoutEmptinessProofMap;
  /** Normalized holder File Scope fingerprint when evaluating a release receipt. */
  scopeFingerprint?: string;
}

/*
FNXC:OverlapScheduling 2026-08-29-05:49:
File-scope ownership is a lifetime contract: a task keeps its claim until its work has landed, is
deleted, or a non-WIP lane has released its checkout. Paused, failed, and external-blocked
cards therefore retain their claim while their unmerged singular or per-repository checkout exists.
Dormant claims yield while scheduling dependencies are unmet, retaining every checkout and resuming
priority contention once those dependencies are satisfied; active claims retain their existing policy.
Deleting or clearing those checkouts remains the explicit escape hatch for a dead holder.

Check every checkout form before granting a non-WIP card an active lease. A workspace task deliberately
has no singular `task.worktree`, so review and dormant classification must recognize its repository
checkouts. WIP deliberately skips that check because the scheduler moves a task there before implementation
persists a checkout; gating that interval would let a second task begin editing the same files.

FNXC:OverlapScheduling 2026-09-01-14:49:
A card whose only live state is checkout-free planning owns no lease, so overlapping planners remain
independently dispatchable. A hold-lane card retaining a checkout after a replan bounce still owns
unmerged work and keeps its dormant lease; never replace this checkout proof with a column exemption.
*/
export function classifyFileScopeLease(
  task: Task,
  tasks: Task[],
  options?: FileScopeLeaseOptions,
): FileScopeLeaseClassification {
  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-17:00:
  Role questions stay parameterized with literal defaults so callers that cannot resolve a workflow
  retain legacy board semantics rather than silently dropping every overlap lease on renamed boards.
  */
  // FNXC:WorkflowLifecycle 2026-08-30-07:27: DELIBERATE-LITERAL — callers without resolved workflow roles require the legacy WIP fallback.
  const isWipColumn = options?.isWipColumn ?? task.column === "in-progress";
  // FNXC:WorkflowLifecycle 2026-08-30-07:27: DELIBERATE-LITERAL — callers without resolved workflow roles require the legacy review fallback.
  const isReviewColumn = options?.isReviewColumn ?? task.column === "in-review";
  // FNXC:WorkflowLifecycle 2026-08-30-07:27: DELIBERATE-LITERAL — callers without resolved workflow roles require the legacy terminal fallback.
  const isTerminalColumn = options?.isTerminalColumn ?? task.column === "done";

  if (isTerminalColumn || task.deletedAt || task.mergeDetails?.mergeConfirmed === true) {
    return { kind: "none", waivedForTaskIds: [] };
  }

  /*
  FNXC:FileScopeRecovery 2026-10-12-16:07:
  A Clear receipt is a narrow follower waiver, not a lane bypass. Its normalized
  declared-scope fingerprint is mandatory at every admission surface, so an out-of-band
  PROMPT.md scope change fails closed rather than preserving a stale waiver.
  */
  const receipt = task.fileScopeLeaseRelease;
  const receiptMatchesCurrentSafetyBasis = receipt?.holderId === task.id
    && receipt.holderLineageId === task.lineageId
    && receipt.scopeFingerprint === options?.scopeFingerprint
    && (task.paused || task.userPaused)
    && !task.checkedOutBy
    && !task.sessionFile
    && receipt.checkoutEpoch === task.checkoutLeaseEpoch
    && ((receipt.checkoutIdentity === "no-checkout" && !taskHoldsUnmergedCheckout(task))
      || (receipt.checkoutIdentity === "clean-checkout" && taskHoldsUnmergedCheckout(task)));
  const releasedFollowerIds = receiptMatchesCurrentSafetyBasis
    ? receipt!.releasedFollowerIds
    : [];

  if (isWipColumn) {
    return {
      kind: "active",
      /*
      FNXC:OverlapScheduling 2026-08-29-05:49:
      FN-6292's circular-wait break is a waiver only for the holder's unmet dependencies. The holder
      remains visible to unrelated overlapping work, so resolving one dependency cannot reopen an
      unrelated file collision.
      */
      waivedForTaskIds: [...getUnmetSchedulingDependencies(task, tasks, options?.schedulingDependencyOptions), ...releasedFollowerIds],
    };
  }

  /*
  FNXC:OverlapScheduling 2026-11-21-10:26 (RUFU-832): SUPERSEDES the review-lane lease lifetime.
  A review-trait column holds NO file-scope lease. A file-scope lease is a claim on files a card is
  about to WRITE, and a card parked in review writes nothing: implementation and pre-merge remediation
  both run in a WIP-trait column (the built-in coding IR keeps its review/merge nodes in `in-review`
  and `codeReviewRemediationNode` in `in-progress`), so the claim was never the thing protecting the work.
  The squash-time guard does run — `enforceAiMergeSquashGates` re-proves the LANDING card's own declared
  File Scope (`FileScopeViolationError`) — but it proves the landing card stayed inside its own scope;
  it never refuses a landing because an overlapping peer still holds unmerged commits. The only machinery
  that was ever serialized against an unmerged peer is this dispatch-time lease family and its consumers
  (`blockOuterDispatchWhenFileScopeLeaseHeld`, `synchronizeOverlapWaitBeforeExecution`), all pre-execution
  admission; merge-time overlap is resolved by side preference, never by refusal.
  Keeping it made the review lane the only lane that granted the strongest lease with no release owner
  at all — `in-review` is terminal-until-merged, and FN-6292's `reconcileDependencyBlockingLeases`
  rebounds WIP holders only (it calls this classifier with a hard-coded `isWipColumn: true`), so a
  finished card froze every overlapping card forever. Measured on the live board: 140 of 173 waiting
  rows named three holders (`file-scope:RUFU-293` = 104, `file-scope:RUFU-281` = 36,
  `file-scope:RUFU-369` = 4), all three `column=in-review`, two of them operator-paused, none executing.
  That is also why a pause may not be what releases the claim: pausing one review card must be a
  decision about that card, not an accident that halts everything overlapping it, so this branch answers
  `none` before the pause, `status`, `failed`, `merging`, or `checkoutEmptiness` questions are asked.

  What is deliberately UNCHANGED: the checkout and branch stay retained because they are the merge's
  source (the merger reads them, and `autoMerge:false` leaves `in-review` terminal until a human merges)
  — this releases only the scheduling claim, never the work. `taskHoldsUnmergedCheckout` keeps its
  meaning for the WIP and dormant branches; RUFU-200's downgrade-only emptiness proof stays confined to
  the dormant branch; and `resolveBaseBranch`'s stacking guard on a review-lane predecessor is a
  base-branch decision, not a lease, so a dependent still rebuilds on its predecessor's branch.

  Consequence for the option plumbing: the completion-handoff shadow (`mergeRequestContractShadowEnabled`
  + `handoffAccepted`) no longer changes the lease answer — `none` subsumes the exception it used to
  carve out — so a later task can retire those per-pass `getCompletionHandoffAcceptedMarker` reads. The
  reads and the fields stay here untouched so this card changes one decision, not its callers.

  FNXC:FileScopeLeaseHonesty 2026-12-10-16:49:
  Corrects the reassurance in the note above. The squash-time guard re-proves the landing card's own
  declared File Scope; it does not refuse a landing over an overlapping peer's unmerged commits, and the
  only serialization against an unmerged peer this function family ever provided was the dispatch-time
  lease itself. Merge-time overlap is resolved by side preference, never by refusal. The phantom
  merge-door identifier the superseded architecture sentence cited is recorded only in the scan constant
  of `packages/engine/src/__tests__/file-scope-lease-doc-accuracy.test.ts`; this comment family never
  restates it. Comment lines only — every classifier decision RUFU-832 shipped is byte-identical.
  */
  if (isReviewColumn) {
    return { kind: "none", waivedForTaskIds: [] };
  }

  // A dormant checkout preserves work, but cannot win admission while its owner is
  if (getUnmetSchedulingDependencies(task, tasks, options?.schedulingDependencyOptions).length > 0) {
    return { kind: "none", waivedForTaskIds: [] };
  }

  /*
  FNXC:OverlapScheduling 2026-09-08-20:55 (RUFU-200):
  This is the ONLY branch that consults the checkout-emptiness proof, and it is a downgrade-only input:
  an `empty` proof releases the dormant lease, while `occupied`, `unknown`, or no proof at all keeps it.
  A retained checkout in a planning/hold lane with zero commits and a clean tree is not work to preserve
  — it is the phantom that deadlocked RUFU-198's peer RUFU-199 forever.
  Since RUFU-832 the review branch above never reaches the checkout question at all (it answers `none`
  for its whole lane), so this downgrade is confined to hold/planning lanes. The downgrade itself is
  still deliberately NOT applied to a retained checkout in any lane whose card could still be writing,
  and WIP skips the checkout question entirely by design (see the FNXC above).
  */
  return {
    kind: taskHoldsUnmergedCheckout(task, options?.checkoutEmptiness) ? "dormant" : "none",
    waivedForTaskIds: releasedFollowerIds,
  };
}

/**
 * Compatibility wrapper retained for callers that only need to know whether a task holds any lease.
 */
/*
FNXC:FileScopeRecovery 2026-10-12-16:23:
A clean-checkout receipt is only proof at the instant Clear inspected it. Scheduler and
outer-dispatch admission must re-inspect every retained checkout after a restart so external
edits or commits cannot continue waiving a holder whose durable epoch did not change.

FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077):
The inspection runs through the store's argv seam with no shell, so the POSIX-only
single-quote wrapping helper is deleted — with argv there is nothing to quote on
either platform, and the engine consumes the store method rather than forking a second
git executor. The dedupe, the dirt test, and the === "0" count test are unchanged.
*/
async function retainedCheckoutRemainsClean(store: TaskStore, task: Task): Promise<boolean> {
  if (!task.baseCommitSha) return false;
  const checkoutPaths = [
    ...(task.worktree ? [task.worktree] : []),
    ...Object.values(task.workspaceWorktrees ?? {}).flatMap((entry) => entry?.worktreePath ? [entry.worktreePath] : []),
  ];
  if (checkoutPaths.length === 0) return false;
  return (await Promise.all([...new Set(checkoutPaths)].map(async (path) => {
    const status = await store.runGitArgvCommand(
      ["-C", path, "status", "--porcelain", "--untracked-files=all"],
      5_000,
    );
    if (status.exitCode !== 0 || status.timedOut || status.bufferExceeded || status.stdout.trim()) return false;
    const commits = await store.runGitArgvCommand(
      ["-C", path, "rev-list", "--count", `${task.baseCommitSha}..HEAD`],
      5_000,
    );
    return commits.exitCode === 0 && !commits.timedOut && !commits.bufferExceeded && commits.stdout.trim() === "0";
  }))).every(Boolean);
}

/**
 * Recheck durable clean-checkout waivers before a scheduler-owned admission decision.
 * A failed inspection clears only the receipt behind its revision fence and always returns
 * a local no-waiver snapshot, even when a concurrent writer has already changed the row.
 */
export async function invalidateMismatchedFileScopeLeaseRelease(
  store: TaskStore,
  task: Task,
  scopeFingerprint: string | undefined,
): Promise<Task> {
  const receipt = task.fileScopeLeaseRelease;
  if (!receipt || receipt.scopeFingerprint === scopeFingerprint) return task;
  /*
  FNXC:FileScopeRecovery 2026-10-12-17:09:
  A scope mismatch is not a display-only disagreement: clear the receipt behind its
  revision fence so scheduler, outer dispatch, and a later restart all reacquire the claim.
  */
  await store.updateTaskAtomic(task.id, (current) =>
    current.fileScopeLeaseRelease?.revision === receipt.revision
      && current.fileScopeLeaseRelease.scopeFingerprint === receipt.scopeFingerprint
      ? { fileScopeLeaseRelease: undefined }
      : null,
  );
  return { ...task, fileScopeLeaseRelease: undefined };
}

export async function revalidateFileScopeLeaseReleases(store: TaskStore, tasks: Task[]): Promise<Task[]> {
  const revalidated = await Promise.all(tasks.map(async (task) => {
    if (task.fileScopeLeaseRelease?.checkoutIdentity !== "clean-checkout") return task;
    if (await retainedCheckoutRemainsClean(store, task)) return task;
    await store.updateTaskAtomic(task.id, (current) =>
      current.fileScopeLeaseRelease?.revision === task.fileScopeLeaseRelease?.revision
        ? { fileScopeLeaseRelease: undefined }
        : null,
    );
    return { ...task, fileScopeLeaseRelease: undefined };
  }));
  return revalidated;
}

export function shouldHoldActiveFileScopeLease(
  task: Task,
  tasks: Task[],
  options?: FileScopeLeaseOptions,
): boolean {
  /* FNXC:LaneWiring 2026-08-30-00:20: name the lane answers this wrapper forwards. A bare `options`
     pass reads as unwired to the lane-wiring census; the spread keeps every other option intact.
     RUFU-200 adds the named `checkoutEmptiness` forward for the same reason — a wrapper that silently
     dropped the proof would make the two entry points disagree on the same holder. */
  return classifyFileScopeLease(task, tasks, {
    ...options,
    checkoutEmptiness: options?.checkoutEmptiness,
    isWipColumn: options?.isWipColumn,
    isReviewColumn: options?.isReviewColumn,
    isTerminalColumn: options?.isTerminalColumn,
  }).kind !== "none";
}

export function findHigherPriorityQueuedOverlap(
  candidate: QueuedOverlapCandidate,
  queuedScopes: QueuedOverlapCandidate[],
  overlap: (a: string[], b: string[]) => boolean,
): QueuedOverlapCandidate | null {
  let higher: QueuedOverlapCandidate | null = null;

  for (const queued of queuedScopes) {
    if (queued.id === candidate.id) continue;
    if (!queued.scope.length || !candidate.scope.length) continue;
    if (!overlap(candidate.scope, queued.scope)) continue;

    if (compareTasksByQueueOrder(queued, candidate) < 0) {
      if (!higher || compareTasksByQueueOrder(queued, higher) < 0) {
        higher = queued;
      }
    }
  }

  return higher;
}

type ConcurrencyGateName = "maxConcurrent" | "maxWorktrees" | "semaphore";

interface ConcurrencyGateSnapshot {
  used: number;
  limit: number;
  slack: number;
}

/**
 * U6 (KTD-10): a per-(workflow, column) capacity gate, the generalization of the
 * three legacy gates to workflow-defined WIP columns. Additive — the three-gate
 * report shape (maxConcurrent/maxWorktrees/semaphore) is preserved verbatim; this
 * is an optional extra field populated only when the workflowColumns flag is ON.
 */
interface PerColumnCapacityGate {
  workflowId: string;
  columnId: string;
  used: number;
  limit: number;
  slack: number;
}

interface ConcurrencyGateDiagnostic {
  available: number;
  bindingGates: ConcurrencyGateName[];
  maxConcurrentGate: ConcurrencyGateSnapshot;
  /*
  FNXC:CapacityModel 2026-07-28-11:35:
  OPTIONAL because worktrees can be turned off as a capacity dimension
  (`settings.worktreeLimitEnabled === false` → "limit via total agents only").

  When off, this field is ABSENT — there is no worktree gate object, not a gate
  holding Infinity and not a comparison skipped by convention. That is deliberate
  and is the operator's explicit requirement: an inert limiter must be incapable
  of binding, not merely unlikely to. Optionality moves the guarantee into the
  type system — `diagnostic.maxWorktreesGate.limit` does not compile without a
  presence check, so a future edit cannot reintroduce a silent worktree
  comparison in OFF mode. `bindingGates` can never contain "maxWorktrees" there.
  */
  maxWorktreesGate?: ConcurrencyGateSnapshot;
  semaphoreGate?: ConcurrencyGateSnapshot;
  holders: {
    maxConcurrent: string[];
    maxWorktrees?: string[];
    semaphore?: string[];
  };
  /** U6: additive per-column capacity gates (flag-ON only; omitted otherwise so
   *  the legacy three-gate report shape is byte-identical when the flag is OFF). */
  perColumnGates?: PerColumnCapacityGate[];
}

function recoverIdleSemaphoreLeak(
  semaphore: AgentSemaphore | undefined,
  tasks: Task[],
  source: string,
  candidateSinceMs: number | null,
  inFlightCount: number = 0,
): number | null {
  const result = recoverIdleSemaphoreLeakCandidate({
    semaphore,
    tasks,
    candidateSinceMs,
    inFlightCount,
  });
  if (result.reconciliation?.changed) {
    schedulerLog.warn(
      `${source}: recovered stale semaphore active count ${result.reconciliation.before} -> ${result.reconciliation.after} ` +
      "(semaphore over-held vs persisted+in-flight top-level agent work)",
    );
  }
  return result.candidateSinceMs;
}

/*
FNXC:DormantRetainedRelease 2026-12-12-06:23 (RUFU-753):
Exported (was module-private) so the symptom-verification suite can reproduce the reported freeze
with the PRODUCTION gate derivation instead of a replica: retainedWorktreeHolderTaskIdsFromStore is
the only capacity-claim derivation, and this diagnostic is what turned 28 present retained paths
against a ceiling of 4 into 185 first-node capacity suspends. Signature and behaviour unchanged.
*/
export function computeConcurrencyGateDiagnostic(params: {
  agentSlots: number;
  maxConcurrent: number;
  activeWorktrees: number;
  /*
  FNXC:CapacityModel 2026-07-28-11:35:
  `null` means worktrees are not a capacity dimension for this project
  (`settings.worktreeLimitEnabled === false`) — NOT "unlimited". Callers resolve it
  through `resolveWorktreeCapacityLimit` so the OFF convention has exactly one
  expression; passing a raw number here cannot accidentally re-enable the gate
  because the resolver is the only thing that produces this value.
  */
  maxWorktrees: number | null;
  semaphore?: AgentSemaphore;
  inProgressTaskIds: string[];
  startedThisTick?: number;
  /**
   * Live top-level running-agent claim (planning + in-progress + active in-review,
   * optionally merged with semaphore.activeCount). When provided, the shared
   * semaphore gate uses this instead of only in-progress agentSlots.
   */
  topLevelClaimedSlots?: number;
  /** FNXC:WorktreeCapacity 2026-08-01-04:38: active task ids occupying worktree-capacity slots. */
  worktreeHolderTaskIds?: string[];
  /** U6: additive per-column capacity gates (flag-ON only). Omitted → the legacy
   *  three-gate report is byte-identical. */
  perColumnGates?: PerColumnCapacityGate[];
}): ConcurrencyGateDiagnostic {
  const startedThisTick = Math.max(0, Math.floor(params.startedThisTick ?? 0));
  const maxConcurrentUsed = params.agentSlots + startedThisTick;
  const maxWorktreesUsed = params.activeWorktrees + startedThisTick;
  const maxConcurrentGate: ConcurrencyGateSnapshot = {
    used: maxConcurrentUsed,
    limit: params.maxConcurrent,
    slack: params.maxConcurrent - maxConcurrentUsed,
  };
  // Worktrees off → no gate object at all. See the FNXC on `maxWorktreesGate`.
  const maxWorktreesLimit = params.maxWorktrees;
  const maxWorktreesGate: ConcurrencyGateSnapshot | undefined =
    maxWorktreesLimit === null
      ? undefined
      : {
        used: maxWorktreesUsed,
        limit: maxWorktreesLimit,
        slack: maxWorktreesLimit - maxWorktreesUsed,
      };
  const semaphoreGate = params.semaphore
    ? (() => {
      /*
      FNXC:GlobalConcurrencyControls 2026-07-14-18:30:
      Global semaphore pressure must include every live top-level agent holder (planning triage and active in-review), not only in-progress WIP, otherwise the hold/release sweep can admit an executor on top of a full planner fleet and the footer shows running > cap.
      */
      const claimed = params.topLevelClaimedSlots
        ?? Math.max(0, params.semaphore.activeCount, params.agentSlots);
      const used = Math.max(0, claimed) + startedThisTick;
      return {
        used,
        limit: params.semaphore.limit,
        slack: params.semaphore.limit - used,
      };
    })()
    : undefined;
  const available = Math.min(
    maxConcurrentGate.slack,
    maxWorktreesGate?.slack ?? Infinity,
    semaphoreGate?.slack ?? Infinity,
  );

  const bindingGates: ConcurrencyGateName[] = [];
  if (maxConcurrentGate.used >= maxConcurrentGate.limit) bindingGates.push("maxConcurrent");
  if (maxWorktreesGate && maxWorktreesGate.used >= maxWorktreesGate.limit) bindingGates.push("maxWorktrees");
  if (semaphoreGate && semaphoreGate.used >= semaphoreGate.limit) bindingGates.push("semaphore");

  return {
    available,
    bindingGates,
    maxConcurrentGate,
    maxWorktreesGate,
    semaphoreGate,
    holders: {
      maxConcurrent: [...params.inProgressTaskIds],
      maxWorktrees: maxWorktreesGate ? [...(params.worktreeHolderTaskIds ?? params.inProgressTaskIds)] : undefined,
      semaphore: semaphoreGate ? [...params.inProgressTaskIds] : undefined,
    },
    // U6: additive only — present when flag-ON, omitted otherwise.
    ...(params.perColumnGates ? { perColumnGates: params.perColumnGates } : {}),
  };
}

/*
FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
The cards standing in the way of a concurrency refusal, read off the SAME diagnostic that produced its History
sentence, so the stall episode and that sentence can never name different people. Unioned over EVERY binding
rather than narrowed to the first: when `maxConcurrent` and the semaphore bind together, naming only one gate's
occupants would list some of the cards in the way and silently drop the rest, a partial claim dressed as a
complete one.

`undefined` when nothing binds is a refusal and not an oversight: a diagnostic with no binding gate has no
occupant set that caused anything, and answering `[]` there would assert "full at zero occupancy" — the exact
conflation RUFU-372 names, where an empty list means a genuine limit-0 refusal and absence means unrecorded.
*/
function concurrencyHolders(diagnostic: ConcurrencyGateDiagnostic): string[] | undefined {
  if (diagnostic.bindingGates.length === 0) return undefined;
  const ids = new Set<string>();
  for (const gate of diagnostic.bindingGates) {
    for (const id of diagnostic.holders[gate] ?? []) ids.add(id);
  }
  return ids.size > 0 ? [...ids] : undefined;
}

export function formatConcurrencyLimitReason(diagnostic: ConcurrencyGateDiagnostic): string {
  const holdersText = (gate: ConcurrencyGateName): string => {
    const holders = diagnostic.holders[gate];
    return holders && holders.length > 0 ? holders.join(", ") : "none";
  };
  const gateLabel = diagnostic.bindingGates.join(", ");
  const details = [
    `maxConcurrent used=${diagnostic.maxConcurrentGate.used}/${diagnostic.maxConcurrentGate.limit} (holders: ${holdersText("maxConcurrent")})`,
  ];
  /*
  FNXC:CapacityModel 2026-07-28-11:35:
  Omit the worktree line entirely when worktrees are off. Printing
  "maxWorktrees used=2/Infinity" would tell an operator a limiter is present and
  merely generous, which is the opposite of true — it is not consulted at all.
  This string is the operator's answer to "why is my card queued?", so an absent
  dimension must be absent from the answer.
  */
  if (diagnostic.maxWorktreesGate) {
    details.push(
      `maxWorktrees used=${diagnostic.maxWorktreesGate.used}/${diagnostic.maxWorktreesGate.limit} (holders: ${holdersText("maxWorktrees")})`,
    );
  }
  if (diagnostic.semaphoreGate) {
    const semaphoreUsed = Math.max(0, diagnostic.semaphoreGate.used);
    details.push(
      `semaphore used=${semaphoreUsed}/${diagnostic.semaphoreGate.limit} (holders: ${holdersText("semaphore")}; note: semaphore slots may include triage/merge agents outside in-progress)`,
    );
  }
  return `queued — concurrency limit reached: gate=${gateLabel}; ${details.join("; ")}`;
}

export function formatConcurrencyLimitMemoKey(diagnostic: ConcurrencyGateDiagnostic): string {
  const gates = diagnostic.bindingGates.join(",");
  return `queued-concurrency:${gates || "none"}`;
}

export interface SchedulerOptions {
  /** Max concurrent in-progress tasks. Default: 2 */
  maxConcurrent?: number;
  /** Max worktrees for active (in-progress) tasks. Default: 4 */
  maxWorktrees?: number;
  /** Milliseconds between scheduling polls. Default: 15000 */
  pollIntervalMs?: number;
  /*
  FNXC:CapacitySlotCost 2026-10-29-12:02 (RUFU-698 Step 2):
  Clock for the hold-release sweep's budget accounting. Production keeps the real clock (`Date.now`).
  The seam exists because the sweep's ONLY budget instrument is elapsed `now()` deltas: a board-scale
  fit verdict — does a ~300-card sweep complete inside `SWEEP_BUDGET_MS` while driving the REAL
  reservation closure? — is otherwise inexpressible, because a 249-card sweep over a test store
  measures ~27 ms of real time and the only way to make real time cross a 10 s budget is to sleep
  for 10 s, which the standing no-slow-tests rule forbids.

  Charging a modelled per-read latency to THIS clock is what the card's Measurement Contract calls
  Class C: a valid fit verdict ("this board fits the budget iff a read costs at most N ms"), never a
  production latency figure. Default behavior is byte-identical to the previous hardcoded `Date.now()`.
  */
  holdReleaseClock?: () => number;
  /**
   * Shared concurrency semaphore. When provided, the scheduler uses
   * `semaphore.availableCount` to avoid scheduling more tasks than the
   * global concurrency limit allows (accounting for triage and merge
   * agents that also hold slots).
   */
  semaphore?: AgentSemaphore;
  /** Optional AgentStore for durable-agent state rollback during overlap requeue. */
  agentStore?: AgentStore;
  /** Optional live executor signal that preserves parked durable-agent links while work is truly active. */
  hasActiveAgentExecution?: (agentId: string) => boolean;
  /** Called when scheduler starts a task */
  onSchedule?: (task: Task) => void;
  /** Advisory sibling-lane nudge when a card leaves the WIP membership set. */
  onCapacityReleased?: (source: "wip-column") => void;
  /** Called when a task is blocked by deps */
  onBlocked?: (task: Task, blockedBy: string[]) => void;
  /** Called when a mission-linked task fails and is queued for retry handling. */
  onTaskFailed?: (taskId: string) => void | Promise<void>;
  /** Optional PR monitor for tracking in-review PRs */
  prMonitor?: PrMonitor;
  /** Optional MissionStore for slice activation and auto-advance */
  missionStore?: MissionStore | AsyncMissionStore;
  /** Optional lease manager used to recover stale checkout leases before scheduling. */
  leaseManager?: MeshLeaseManager;
  /** Optional MissionAutopilot for autonomous mission progression */
  missionAutopilot?: import("./missions/mission-autopilot.js").MissionAutopilot;
  /**
   * Called when a task with a closed/merged PR moves out of in-review
   * and the PrMonitor has buffered actionable comments.
   * The callback receives the task ID, PR info, and the drained comments.
   * If no comments were buffered, this callback is NOT invoked.
   */
  onClosedPrFeedback?: (
    taskId: string,
    prInfo: PrInfo,
    comments: PrComment[]
  ) => void | Promise<void>;
  /** Optional MissionExecutionLoop for validation cycle handling */
  missionExecutionLoop?: import("./missions/mission-execution-loop.js").MissionExecutionLoop;
  /** Optional NodeHealthMonitor for node health checks during dispatch.
   *  Reserved for FN-2722-C (unavailable node policy enforcement).
   *  Accepted here so the option can be wired at construction time. */
  nodeHealthMonitor?: import("./project/node-health-monitor.js").NodeHealthMonitor;
  /** Optional dispatch validator used to block dispatch on configuration issues before health policy checks. */
  validateNodeDispatch?: (nodeId: string) => Promise<NodeDispatchValidationResult>;
  /** Local node identifier used to distinguish self-owned leases from foreign-owned leases. Default: "local". */
  localNodeId?: string;
  /*
  FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458):
  this engine's own central.nodes registry id, stamped onto `executedNodeId` in the dispatch
  commit patch — the execution-side record the node-scoped work view reads (RUFU-1446 showed only
  PINNED tasks, and pinning is routing, not execution). Getter, not a value: the id is resolved in
  InProcessRuntime.start() after the async registry read (same reason as `isSlaveMode`).
  Absent/undefined = no attribution — a dispatch without a resolved identity keeps no execution
  record rather than a guessed one. The hold→WIP sweep is the only mover across that seam, so
  this one stamp covers every execution dispatch.
  */
  getOwnNodeId?: () => string | undefined;
  /*
  FNXC:SlaveScopedDispatch 2026-12-09-14:58:
  Master/slave topology on a shared database (RUFU-1412 scope B/C). When true this engine is a
  scoped WORKER: it dispatches only tasks routed to itself and defers every unrouted task to the
  master. The getter shape mirrors the executor's getLocalNodeId - the flag is resolved in
  InProcessRuntime.start() AFTER the async registry read, while scheduler options are constructed
  before it, so a captured value would freeze `false` and silently re-open the whole-board race.
  */
  isSlaveMode?: () => boolean;
  /** Optional shared auto-claim snapshot manager for invalidation on task mutations. */
  snapshotManager?: AutoClaimSnapshotManager;
  /**
   * FNXC:GlobalConcurrencyControls 2026-07-17-00:00:
   * Live count of top-level triage sessions that already hold a semaphore slot
   * but have not yet persisted `status:"planning"` (pre-planning `processing`
   * entries). Read lazily on each scheduling pass and fed into stale-semaphore
   * recovery as `inFlightCount` so the scheduler's reclaim bound never undercounts
   * a live triage acquire — otherwise a pre-planning triage slot would look like
   * leaked excess (bound=0 → fast idle window) and get released, admitting an
   * agent above the configured limit (Greptile PR #2265, "Scheduler Omits Live
   * Triage Slots"). Matches the triage service's own `inFlightCount` semantics.
   */
  getInFlightTopLevelCount?: () => number;
}

/**
 * Scheduler watches the "todo" column and moves tasks to "in-progress"
 * when their dependencies are satisfied and concurrency allows.
 *
 * It respects:
 * - Dependency ordering (tasks depending on others wait)
 * - Concurrency limits (max N tasks in-progress at once)
 *
 * **Dynamic settings reload:** On every `schedule()` call the scheduler
 * reads `maxConcurrent`, `maxWorktrees`, and `pollIntervalMs` from the
 * persisted store settings (`store.getSettings()`).  This means changes
 * made via the dashboard Settings modal (`PUT /settings`) take effect on
 * the very next poll cycle without an engine restart.  The poll interval
 * itself is also refreshed: if `pollIntervalMs` differs from the active
 * timer, the `setInterval` is transparently restarted.
 */
function releaseReservedSlot(reservedSlots: number): number {
  return Math.max(0, reservedSlots - 1);
}

/**
 * FNXC:DependencyUnblock 2026-08-10-08:20:
 * Dependency auto-unblock clears ONLY the `queued` blocked marker it owns — never an arbitrary lifecycle status.
 *
 * Both unblock paths used to write `status: null` unconditionally, meaning to undo the `status: "queued"` the
 * blocked branch sets a few lines up. But `status` is a shared lifecycle channel, and the value most likely to
 * be sitting there is `needs-replan` — the graph's durable replan signal, and the ONLY thing that re-admits a
 * hold-column card to planning (`isTaskAwaitingPlanning` refuses a card whose PROMPT.md is already a real spec).
 *
 * FN-8923 died exactly here. Its plan node held on principal routing, triage correctly recorded
 * `needs-replan`, and then its blocker completing nulled that status. From that moment the card was invisible
 * to BOTH lanes: triage saw a fully-written spec with no replan flag and skipped it, while the executor's
 * `isUnplannedForExecution` still refused to dispatch because no capacity-boundary continuation existed. It sat
 * silent in Todo for 7+ hours with zero run-audit rows — not stuck in a retry loop, simply unowned.
 */
export function clearBlockedStatusOnly(dependent: Pick<Task, "status">): { status: null } | Record<string, never> {
  return dependent.status === "queued" || dependent.status == null ? { status: null } : {};
}

/**
 * What ONE hold/release pass recorded, kept after the pass ends so the execute lane can answer
 * cross-lane capacity questions outside a scheduler tick (RUFU-879).
 *
 * `capacityDeclined` and `capacityDeclinedCandidates` are the same population seen two ways — the id
 * list is what a log line and an assertion read, the candidate rows are what the lane view returns —
 * and both are produced from the same loop so they cannot disagree.
 */
export type HoldReleaseSweepPassResult = {
  released: string[];
  held: Array<{ taskId: string; reason: string }>;
  /** Cards that reached `admitNext` this pass and were declined there, in the order they were refused. */
  capacityDeclined: string[];
  /** The rows behind `capacityDeclined`, so the durable view needs no second board read to rebuild. */
  capacityDeclinedCandidates: AdmissionCandidate[];
  /**
   * Handoffs this lane still carries, LIVE through the pass that published it (RUFU-879): the array is
   * the ledger's own, so a claim taken afterwards by another lane's `admitNext` shows up here without any
   * pass having to run. A `schedule()` pass lists them and then ends them in its own `finally`, so an
   * empty list after a pass means the belt ran, not that nothing was ever claimed.
   */
  pendingReservations: AdmissionCandidate[];
  /**
   * Claims the pass-end belt ended because the pass received them and did not dispatch them. Counted
   * rather than listed because their ownership is gone by the time anyone reads this: the number is the
   * evidence that a handoff was taken and wasted, which is the fact an operator needs.
   */
  retiredReservations: number;
};

export class Scheduler {
  private running = false;
  /**
   * FNXC:ProjectRuntimeOff 2026-11-07-15:56:
   * Mirrors the owning project's runtime gate. It is pushed in from the runtime rather than
   * read from settings here, because reading it inside `schedule()` would itself be the store
   * read this gate exists to eliminate.
   */
  private runtimeGateOpen = true;
  /*
  FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593):
  `scheduling` / `schedulingSince` were a bare boolean and a clock with no generation, so a pass could be
  cleared by a caller that never authored it and the only automatic release was the 600 s watchdog fuse.
  The marker is now a SingleFlightGuard, so release is owner-checked and a pass older than its deadline is
  force-opened deterministically with its write authority revoked.

  `schedulingPhase` stays the scheduler's own leg label: it is what `describeStuckPass()` and the
  `scheduler:pass-stalled` audit row render, and both are pinned by tests. It is written through
  `markPassPhase()`, which refuses a stale generation, because the guard's own progress mark does — a
  superseded pass that kept labelling its legs would keep a successor's watchdog from ever firing.
  */
  private readonly passGuard = createSingleFlightGuard();

  /** Whether a schedule pass currently owns the guard — the read-only half of the old `scheduling` flag. */
  private get passInFlight(): boolean {
    return this.passGuard.state.active;
  }
  /*
  FNXC:SchedulerPassPhase 2026-10-29-20:05 (RUFU-823):
  The schedule watchdog force-opens its re-entrance guard after 600 s and named only the elapsed time, so an operator reading `previous pass still marked in-flight after 600s` could not say WHICH board was stuck or WHERE inside the pass it sat. The sibling continuation-drain watchdog already solves this with a `workflowContinuationDrainPhase` label (in-process-runtime.ts); this field gives `schedule()` the same property. Measured need: 66 force-open warnings in one 3-hour window across a 20-project process, with no way to attribute a single one of them.

  The phase is diagnostic state only. No read path, badge, or lifecycle decision derives from it, and it is cleared with the guard so a finished pass never reports a stale leg.
  */
  private schedulingPhase: SchedulePassPhase = "idle";
  /*
  FNXC:SchedulerPassPhase 2026-10-30-13:58 (RUFU-830):
  One audit row per stall EPISODE, not per tick. A pass that stays in flight keeps tripping the guard on
  every interval, so an un-deduped emit would write a row per tick for the whole stall and turn the
  rarest high-value signal into the noisiest one — the shape FN-8600 had to bound for plan-admission
  throttling. Reset when a pass starts, so the next stall is a new episode.
  */
  private stallReportedForPass = false;
  private immediateSchedulePending = false;
  private wasWorktreeLimited = false;
  private wasGlobalPaused = false;
  private wasEnginePaused = false;
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  /** The interval (ms) of the currently active `setInterval` timer. */
  private activePollMs: number | null = null;
  /** Tracks which task IDs are currently paused, to detect unpause transitions. */
  private pausedTaskIds = new Set<string>();
  /**
   * FNXC:CodingIdeasWorkflow 2026-07-25-13:10:
   * Tracks task IDs last seen with status "planning", so the planning -> dispatchable transition
   * can trigger an immediate scheduling pass. Plan-in-place workflows clear status without a
   * task:moved, so this is the only signal that the card just became executable.
   */
  private planningTaskIds = new Set<string>();
  /*
  FNXC:PlanReviewApproval 2026-08-04-00:26:
  Wake dispatch on the observed hold edge or the durable approval marker. The latter covers a
  restart or cross-process update that did not deliver the earlier awaiting-approval event.
  */
  private approvalHeldTaskIds = new Set<string>();
  private approvalReleasedTaskIds = new Set<string>();
  /** Tracks mission-linked tasks observed with status=failed before moveTask clears status/error. */
  private failedTaskIds = new Set<string>();
  /** Tracks tasks blocked by unavailable-node policy to deduplicate block log entries. */
  private wasNodeBlocked = new Set<string>();
  /** Tracks tasks blocked by missing project-node mapping to deduplicate block log entries. */
  private wasNodeDispatchValidationBlocked = new Set<string>();
  /** Tracks tasks queued due to missing permanent executors when ephemeral workers are disabled. */
  private wasPermanentAgentUnavailable = new Set<string>();
  /** Tracks dispatch-queued reason signatures to avoid per-tick log spam. */
  private wasDispatchQueuedReasonLogged = new Set<string>();
  /** Tracks per-task symbol-lock renewal outcomes so a persistent loss/error reports once, not once per poll. */
  private readonly symbolLockRenewalLog = createRepeatSuppressedLog();
  /*
  FNXC:PumpGuardOwnership 2026-12-02-11:05 (RUFU-593):
  The hold/release abandonment sentence is evaluated PER CANDIDATE, so a revoked pass walking a 300-card
  board used to print 300 identical warn lines for one event. The wedge is the transition; the candidates
  after it are the same state. Suppressed to one line per wedged pass, re-armed by the next healthy pass.
  */
  private readonly holdReleaseAbandonLog = createRepeatSuppressedLog();
  /** Tracks per-task candidacy fingerprints for task:updated auto-claim invalidation gating. */
  private lastAutoClaimFingerprint = new Map<string, string>();
  /** Tracks observed overlap blockers so only their removal can trigger an event-driven reevaluation. */
  private overlapBlockedTaskIds = new Set<string>();
  /** Startup hydration is awaited by clear events so a persisted blocker survives a scheduler restart. */
  private overlapBlockerHydration: Promise<void> = Promise.resolve();
  private overlapBlockerHydrationGeneration = 0;
  /** Tracks recent engine-sourced in-progress → todo requeues to prevent immediate re-dispatch races. */
  private recentEngineTodoRequeues = new Map<string, string>();
  private readonly staleTaskReporter: StaleTaskReporter;
  private readonly backlogPressureReporter: BacklogPressureReporter;
  private readonly unlinkedMissionsAdvisoryReporter: UnlinkedMissionsAdvisoryReporter;
  private lastStaleTaskReportAt = 0;
  private lastBacklogPressureReportAt = 0;
  private lastUnlinkedMissionsAdvisoryReportAt = 0;
  private lastHeartbeatWriteMs = 0;
  private idleSemaphoreLeakCandidateSince: number | null = null;
  private readonly lastHighOverlapFanoutWarningKey = new Map<string, string>();
  /**
   * Outstanding execute-lane handoffs: capacity another lane's admission call took for a card this lane
   * has not dispatched yet. See `scheduler/execute-handoffs.ts` for what a claim is and why exactly one
   * module ends one; the scheduler's job is to call `retire` at every place a claim legitimately ends.
   */
  private readonly executeHandoffs = new ExecuteHandoffLedger(() => this.options.semaphore?.release());
  /**
   * Whether a pause held the board the LAST time this scheduler measured settings, maintained at every
   * point `schedule()` reads them — including the two pause early returns, which read settings and then
   * leave before anything else records it.
   *
   * The admission provider reads this instead of the store because `admitNext` drains every provider's
   * refresh inside ONE serialized window: a refresh that performs I/O makes every other lane wait on
   * this lane's database, and an admission is on the dispatch critical path. One boolean per pass, read
   * from the pass that was already going to read it, gives the provider the same answer for free. Its
   * worst staleness is one poll interval, and the two directions of that staleness are not symmetric:
   * publishing for one interval into a pause lets a declined card take a handoff that the same lane's
   * next pass ends (the pass-end belt runs on the pause arms too), while suppressing one interval after
   * a pause lifts withholds a slot from work that is genuinely ready — so keeping the flag fresh is what
   * the lane cadence already does, and neither direction leaks capacity.
   */
  private laneBoardPaused = false;
  /** Claims the current pass ended at its own `finally`; folded into the pass result and then reset. */
  private passEndRetiredReservations = 0;
  /**
   * What the most recent hold/release pass learned at the admission gate — the execute lane's
   * durable view for cross-lane arbitration (RUFU-879). `null` only before the first pass.
   */
  private sweepResult: HoldReleaseSweepPassResult | null = null;
  private unregisterAdmissionProvider?: () => void;

  /**
   * Async listener guard convention:
   * - Any async mission helper invoked from event listeners is wrapped in internal try/catch
   *   (`handleMissionTaskMove` / `handleMissionTaskCompletion`).
   * - Fire-and-forget Promise chains in listeners terminate with `.catch(...)`.
   * Keep this invariant when adding new async EventEmitter callbacks.
   */
  constructor(
    private store: TaskStore,
    private options: SchedulerOptions = {},
  ) {
    this.staleTaskReporter = new StaleTaskReporter({ store: this.store });
    this.backlogPressureReporter = new BacklogPressureReporter({
      store: this.store,
      projectId: this.store.getRootDir(),
      logger: schedulerLog,
    });
    this.unlinkedMissionsAdvisoryReporter = new UnlinkedMissionsAdvisoryReporter({
      store: this.store,
      projectId: this.store.getRootDir(),
      logger: schedulerLog,
    });
    /*
    FNXC:ConcurrencyAdmission 2026-07-21-22:30:
    FN-8453's union must outlive a single scheduler poll. A temporary provider
    was gone before planning/merge asked for capacity, allowing newer work to
    overtake ready execute work. The refreshed map is the durable lane view.

    FNXC:ConcurrencyAdmission 2026-12-05-01:38 (RUFU-879):
    That promise had been unkept since U11 (`a2b4ca76ac`) deleted the legacy todo dispatcher, which
    was the only writer of the map this provider read: the registration stayed, the projection behind
    it went, and every cross-lane capacity question about the execute lane was answered with "this
    lane has nothing waiting".

    FNXC:ConcurrencyAdmission 2026-12-05-04:05 (RUFU-879):
    The restored producer is the hold/release sweep — the pass that already owns execute dispatch and
    already refuses these cards at the admission gate — but it publishes a PROJECTION that the provider
    reads, and does not run the sweep on the provider's behalf. That distinction is not stylistic:
    `admitNext` publishes its `draining` promise before it awaits every provider, so a sweep invoked
    from inside a refresh asks the same project a question it is already answering, and the call hangs
    until the test timeout (measured: six handoff cases, all six at 30 s, coordinator parked in
    `draining`). The provider is therefore silent while a pass owns dispatch, while any pause is active,
    and while it holds a claim it cannot re-price. `refreshExecuteLaneView` and `sweepResult` carry the
    whole contract.
    */
    const projectId = this.store.getRootDir();
    this.unregisterAdmissionProvider = projectAdmissionCoordinator.registerProvider(`execute:${projectId}`, {
      projectId,
      refresh: async () => await this.refreshExecuteLaneView(projectId),
    });
    /**
     * Event-driven scheduling: when a task is created, trigger a scheduling
     * pass immediately instead of waiting for the next poll interval.
     * This reduces latency from up to 15 seconds to near-instant.
     */
    this.store.on("task:created", (task) => {
      this.lastAutoClaimFingerprint.set(task.id, computeAutoClaimFingerprint(task));
      this.options.snapshotManager?.invalidate("task:created");
      /*
      FNXC:EngineDiagnostics 2026-08-03-05:54:
      Event-driven schedule triggers fire on every create/done; the card transition is already
      visible on the board and via task:moved logs. Keep the trigger line debug-only.
      */
      schedulerLog.debug("Task created — triggering scheduling");
      this.requestImmediateSchedule();
    });

    /**
     * Immediate unpause resume: when `globalPause` transitions from `true`
     * to `false`, trigger a scheduling pass right away instead of waiting
     * for the next poll interval (up to 15 s). Only reacts to true→false
     * transitions — no-ops on false→false and true→true.
     *
     * The coalesced immediate-schedule primitive preserves one follow-up pass
     * when a poll-based pass is already in flight.
     */
    this.store.on("settings:updated", ({ settings, previous }) => {
      if (previous.globalPause && !settings.globalPause && this.running) {
        this.requestImmediateSchedule();
      }
    });

    /**
     * Immediate soft-unpause resume: when `enginePaused` transitions from
     * `true` to `false`, trigger a scheduling pass right away instead of
     * waiting for the next poll interval. Same pattern as the globalPause
     * unpause handler above.
     */
    this.store.on("settings:updated", ({ settings, previous }) => {
      if (previous.enginePaused && !settings.enginePaused && this.running) {
        this.requestImmediateSchedule();
      }
    });

    /**
     * PR Monitoring: Start monitoring when a task moves to "in-review",
     * stop monitoring when it moves out.
     * 
     * Also handles mission auto-advance: when a linked task completes,
     * update feature status and potentially activate next pending slice.
     */
    this.store.on("task:moved", async ({ task, from, to, source, lanes }) => {
      /*
      FNXC:WorkflowScheduling 2026-08-12-20:00 (RUFU-073):
      A fresh per-event selectionCache shared by every park-resolution in this handler. The same task
      can be parked-resolved up to 4x in one move (merge, unpause, planning-finished, approval-cleared)
      and each used to be a separate DB read of task_workflow_selection. One Map per task:moved event
      collapses them to a single read. Must not outlive this event: a selection write in a later poll
      is observed on that poll's OWN fresh cache.
      */
      const movedSelectionCache = new Map<string, { workflowId: string; stepIds: string[] } | undefined>();
      /*
      FNXC:CheckoutEmptinessInvalidation 2026-10-02-05:47 (RUFU-487 step 1):
      A move is the lifecycle moment a checkout changes hands — execution starts or ends, a card lands,
      a worktree is released — so the verdicts for THIS task's checkouts are dropped here rather than left
      to expire. Invalidation is event-driven on purpose; the 10s TTL stays only as the backstop it was
      never meant to be alone.
      */
      invalidateEmptinessProofsForTask(this.store.getRootDir(), task);
      this.lastAutoClaimFingerprint.set(task.id, computeAutoClaimFingerprint(task));
      /*
      FNXC:WorkflowResolvedColumns 2026-08-01-05:01:
      The synchronous prologue must remain in the emitter tick: snapshot invalidation, PR monitor
      transitions, mission hand-off, and failure tracking are ordered by
      `scheduler-auto-claim-invalidation.test.ts`. It therefore reads emitter-carried lanes over
      legacy defaults without awaiting. The two SQLite polling-replica emitters that carry no lanes
      retain that legacy behavior; PostgreSQL emitters carry lanes.

      Every later arm is already behind an await, so it resolves the task's workflow asynchronously
      instead of consulting the production-inert sync resolver. This covers forwarded or lane-less
      payloads without changing synchronous ordering. Terminal remains a membership union so a second
      complete-trait column reconciles dependents too.
      */
      const parked = mergeParkedColumns(LEGACY_PARKED_COLUMNS, lanes);
      if (from === parked.hold || to === parked.hold) {
        this.options.snapshotManager?.invalidate(`task:moved:${from}->${to}`);
      }
      // PR Monitoring
      if (this.options.prMonitor) {
        if (to === parked.review && task.prInfo) {
          // Start monitoring existing PR
          const repo = getCurrentRepo(this.store.getRootDir());
          if (repo) {
            this.options.prMonitor.startMonitoring(task.id, repo.owner, repo.repo, task.prInfo);
          }
        } else if (from === parked.review && to !== parked.review) {
          // If task has a closed/merged PR, drain buffered comments before
          // stopping monitoring (drainComments needs the tracked PR to still exist)
          if (task.prInfo && (task.prInfo.status === "closed" || task.prInfo.status === "merged")) {
            const comments = this.options.prMonitor.drainComments(task.id);
            if (comments.length > 0 && this.options.onClosedPrFeedback) {
              void Promise.resolve(this.options.onClosedPrFeedback(task.id, task.prInfo, comments))
                .then(() => {
                  schedulerLog.log(`Invoked onClosedPrFeedback for ${task.id} with ${comments.length} comment(s)`);
                })
                .catch((err) => {
                  schedulerLog.error(`Error in onClosedPrFeedback for ${task.id}:`, err);
                });
            }
          }

          // Task moved out of in-review, stop monitoring
          this.options.prMonitor.stopMonitoring(task.id);
        }
      }

      // Mission progress tracking. Resolve by linked feature instead of only
      // task.sliceId so older one-way-linked mission tasks are kept in sync too.
      if (this.options.missionStore) {
        void this.handleMissionTaskMove(task.id, to);
      }

      // Mission failure tracking: status/error are cleared during moveTask(in-progress → todo),
      // so we pair this with failedTaskIds captured from task:updated events.
      if (task.sliceId && to === parked.hold && this.options.onTaskFailed) {
        if (task.status === "failed" || this.failedTaskIds.has(task.id)) {
          this.failedTaskIds.delete(task.id);
          void Promise.resolve(this.options.onTaskFailed(task.id)).catch((err) => {
            schedulerLog.error(`Error in onTaskFailed for ${task.id}:`, err);
          });
        }
      }

      /*
      FNXC:SchedulerDispatchOscillation 2026-08-02-17:20:
      The settle-window ledger (`recentEngineTodoRequeues`) and the dispatch-oscillation reset are
      CONSUMED SYNCHRONOUSLY, so they must stay in the emitter tick with the rest of the synchronous
      prologue — reading the sync, emitter-lane-aware `parked`, never the async `resolvedParked`.
      FN-8656 moved these two arms behind `await resolveTaskParkedColumns` while converting lane
      lookups; that broke the ordering against the synchronous `task:deleted`/`task:updated`
      handlers, which also mutate `recentEngineTodoRequeues`/oscillation state. Concretely: a card
      requeued to hold then deleted in the same tick had its settle-window SET run a microtask AFTER
      the delete's synchronous CLEAR, so the guard survived deletion and the card never re-dispatched
      (todo-inprogress-flapping.test.ts "clears the settle-window guard when the task is deleted" and
      "resets dispatch oscillation state on forward transition to in-review"). This obeys FN-8656's
      own stated rule: convert to the async resolver ONLY where the answer is consumed asynchronously.
      Production emitters carry lanes, so `parked` resolves renamed hold/wip/review columns here too;
      the lane-less SQLite polling emitters retain the legacy fallback exactly as before.
      */
      if (from === parked.wip && to === parked.hold) {
        if (source === "engine") {
          this.recentEngineTodoRequeues.set(task.id, task.columnMovedAt ?? new Date().toISOString());
        } else {
          this.recentEngineTodoRequeues.delete(task.id);
        }
      } else if (to === parked.review || parked.terminal.has(to)) {
        this.recentEngineTodoRequeues.delete(task.id);
        if (task.dispatchStormCount != null || task.lastDispatchAt != null || task.executeRequeueLoopCount != null || task.executeRequeueLoopSignature != null) {
          void this.store.updateTask(task.id, {
            dispatchStormCount: null,
            lastDispatchAt: null,
            executeRequeueLoopCount: null,
            executeRequeueLoopSignature: null,
          }).catch((error) => {
            schedulerLog.warn(`Failed to reset dispatch oscillation state for ${task.id} on move to ${to}: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      }

      const resolvedParked = mergeParkedColumns(await resolveTaskParkedColumns(this.store, task.id, movedSelectionCache), lanes);

      // FN-3895/FN-3924: complement periodic stale-blockedBy self-healing with immediate
      // blocker reconciliation when a potential blocker reaches a dependency-satisfying column.
      // Invariant: blockedBy must reference a *current* unresolved blocker, else be null.
      /*
      FNXC:WorkflowScheduling 2026-10-04-15:00:
      A moved task is both resolved for its parked lanes and checked as a dependency wake source.
      Share the event-owned selection cache across those two reads so one move cannot issue duplicate
      workflow-selection queries for the same task; later events retain a fresh cache and see changes.
      */
      const movedDependencySatisfactionColumns = await resolveDependencySatisfactionColumns(
        this.store,
        [task],
        new Map<string, WorkflowIr>(),
        movedSelectionCache,
      );
      /*
      FNXC:DependencyWakeup 2026-10-04-08:59:
      DELIBERATE-LITERAL — workflow-derived review membership is authoritative whenever resolution
      succeeds. An omitted map entry means the moved task has no readable workflow, so this legacy
      fallback preserves the prior fail-soft wake-up; deleting it would make unresolved workflows
      permanently unable to wake their blocked dependents when they reach `in-review`.
      */
      const reachedDependencySatisfyingReview = movedDependencySatisfactionColumns.get(task.id)?.review.has(to)
        ?? to === "in-review";
      if (resolvedParked.terminal.has(to) || reachedDependencySatisfyingReview) {
        try {
          const settings = await this.store.getSettings();
          if (!settings.globalPause && !settings.enginePaused) {
            /*
            FNXC:DependencyWakeup 2026-10-04-02:46:
            Dependency-blocked WIP cards intentionally stay silent on their own task updates to avoid
            recursive resume dispatch. A blocker move into a terminal or dependency-satisfying review
            lane is their single event-driven wake-up: reconcile both hold and WIP lanes, then let the
            durable update enter the executor's single-flight resume fence. Reading project WIP roles
            preserves this path on custom boards.
            */
            const dependencyWipColumns = await resolveProjectColumnsForRoles(this.store, ["countsTowardWip"]);
            const dependentsById = new Map<string, Task>();
            /*
            FNXC:AdmissionClaimReadLogFree 2026-10-12-09:21 (memory: the read behind the supervised restarts):
            Both dependent-reconciliation reads in this file (here and the deleted-blocker sibling below) now
            pass `excludeLog`. Proof standard applied per call site, because RUFU-615 keeps `excludeLog`
            opt-in for exactly the sweeps that pattern-match log MARKERS: these loops read only
            `dependent.dependencies` / `blockedBy` / `id`, re-fetch each blocker with `getTask`, and their
            callees — `resolveDependencySatisfactionColumns`, `getUnmetSchedulingDependencies` (both in this
            file, zero `task.log` reads) and `clearBlockedStatusOnly` (typed `Pick<Task, "status">`) — never
            touch the column. `log` is the heaviest column on the board (42.7% of live-row bytes), so a
            lane read that does not need it should not SELECT it.
            */
            for (const dependent of await this.store.listTasks({ column: resolvedParked.hold, slim: true, excludeLog: true })) {
              dependentsById.set(dependent.id, dependent);
            }
            for (const column of dependencyWipColumns) {
              for (const dependent of await this.store.listTasks({ column, slim: true, excludeLog: true })) {
                dependentsById.set(dependent.id, dependent);
              }
            }
            /* One IR cache for the whole reconciliation, per the caller-owned-cache contract. */
            const dependencySatisfactionIrCache = new Map<string, WorkflowIr>();
            for (const dependent of dependentsById.values()) {
              const mentionsCompletedTask = dependent.dependencies.includes(task.id);
              const currentlyBlockedByCompletedTask = dependent.blockedBy === task.id;
              if (!mentionsCompletedTask && !currentlyBlockedByCompletedTask) continue;

              const markerAcceptedByTaskId = settings.mergeRequestContractShadowEnabled === true
                ? new Map(await Promise.all(dependent.dependencies.map(async (depId) => [depId, (await this.store.getCompletionHandoffAcceptedMarker(depId)) !== null] as const)))
                : undefined;
              /*
              FNXC:SchedulerArchiveReads 2026-07-14-19:10:
              Dependency reconciliation is event-scoped. Resolve only the dependent's referenced IDs so one completed task cannot make the scheduler download and parse the entire cold archive.
              */
              const dependencyTasks = (await Promise.all(
                dependent.dependencies.map((dependencyId) => this.store.getTask(dependencyId).catch(() => null)),
              )).filter((candidate) => candidate !== null);
              const satisfactionColumnsByTaskId = await resolveDependencySatisfactionColumns(
                this.store,
                [task, ...dependencyTasks],
                dependencySatisfactionIrCache,
              );
              const unresolvedDeps = getUnmetSchedulingDependencies(
                dependent,
                [dependent, task, ...dependencyTasks],
                {
                  satisfactionColumnsByTaskId,
                  ...(markerAcceptedByTaskId
                    ? {
                      markerAcceptedByTaskId,
                      onParityDiff: (diff: SchedulingDependencyParityDiff) => {
                        this.emitDependencyParityDiff(diff);
                      },
                    }
                    : {}),
                },
              );

              try {
                if (unresolvedDeps.length > 0) {
                  await this.store.updateTask(dependent.id, {
                    status: "queued",
                    blockedBy: unresolvedDeps[0],
                  });
                  await this.store.logEntry(
                    dependent.id,
                    `Auto-reblocked: unresolved dependency ${unresolvedDeps[0]} remains after ${task.id} reached ${to}`,
                  );
                } else {
                  await this.store.updateTask(dependent.id, { blockedBy: null, ...clearBlockedStatusOnly(dependent) });
                  const unblockMessage = currentlyBlockedByCompletedTask
                    ? `Auto-unblocked: blocker ${task.id} reached ${to}`
                    : `Auto-unblocked: blocker ${task.id} reached ${to} — all dependencies satisfied`;
                  await this.store.logEntry(dependent.id, unblockMessage);
                }
              } catch (error) {
                schedulerLog.error(
                  `Failed to reconcile dependent ${dependent.id} for blocker ${task.id}`,
                  error,
                );
              }
            }
          }
        } catch (error) {
          schedulerLog.error(`Failed event-driven blocker reconciliation for ${task.id}`, error);
        }
      }

      /*
      FNXC:WorkflowScheduling 2026-08-28-21:24:
      A card leaving the resolved capacity-column membership frees a project slot. Wake the execution lane and nudge the planning sibling at that event rather than waiting for the timer backstop; the normal admission coordinator and lifecycle gates still decide whether any card can start.
      */
      const vacatedCapacitySlot = resolvedParked.wipColumns.has(from) && !resolvedParked.wipColumns.has(to);
      if (vacatedCapacitySlot && this.running) {
        try {
          this.options.onCapacityReleased?.("wip-column");
        } catch (error) {
          schedulerLog.warn(`Capacity-release wake listener failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      // Event-driven scheduling: terminal, hold, or capacity-vacating moves trigger one pass.
      const shouldWakeForCapacity = vacatedCapacitySlot && this.running;
      if (resolvedParked.terminal.has(to) || to === resolvedParked.hold || shouldWakeForCapacity) {
        /*
        FNXC:EngineDiagnostics 2026-08-03-05:54:
        Duplicate of the column-move lifecycle line; schedule side-effect is not operator-facing.
        */
        schedulerLog.debug(`Task moved to ${to} — triggering scheduling`);
        this.requestImmediateSchedule();
      }
    });

    /**
     * PR Monitoring: Start monitoring when PR is linked to an in-review task.
     * Also detects task-level unpause transitions and triggers immediate scheduling.
     */
    this.store.on("task:updated", (task, meta) => {
      /*
      FNXC:WorkflowScheduling 2026-08-12-20:00 (RUFU-073):
      A fresh per-update selectionCache shared by every park-resolution wake in this handler (unpause,
      planning-finished, approval-cleared). One task:updated can clear all three trackers for the same
      task in a single event, and each wake used to be its own DB read of task_workflow_selection. One
      Map per task:updated event collapses them to a single read per task per event. Fresh per event so a
      selection write in a later event/poll is observed on that event's own cache — never a global/infinite LRU.
      */
      const updatedSelectionCache = new Map<string, { workflowId: string; stepIds: string[] } | undefined>();
      const nextFingerprint = computeAutoClaimFingerprint(task);
      const previousFingerprint = this.lastAutoClaimFingerprint.get(task.id);
      if (!previousFingerprint || previousFingerprint !== nextFingerprint) {
        this.lastAutoClaimFingerprint.set(task.id, nextFingerprint);
        this.options.snapshotManager?.invalidate("task:updated");
      }
      /*
      FNXC:WorkflowEvents 2026-08-01-07:14:
      TaskStore decorates `task:updated` with its cache-warmed lanes, letting the failure and PR
      edge-trigger guards remain synchronous on renamed boards. A missing payload is unknown, not a
      legacy claim, so its fallback stays literal instead of consulting PostgreSQL's default-only sync
      resolver; that preserves existing bridge and cold-cache behaviour without reordering listeners.
      */
      const eventLanes = meta?.lanes;
      // DELIBERATE-LITERAL — absent event metadata is unknown, so the legacy wip fallback stays explicit.
      // Track mission failure signals before moveTask clears failure metadata.
      if (task.sliceId && task.status === "failed") {
        if (eventLanes ? task.column === eventLanes.wip : task.column === "in-progress") this.failedTaskIds.add(task.id);
        /*
        FNXC:MissionReconciliation 2026-08-01-00:00:
        In-place failure parks do not emit task:moved, but they release the
        task's durable symbol lock. Reconcile any mission-linked failure update
        so the roadmap records withheld provenance without fabricating completion.
        */
        if (this.options.missionStore) {
          void this.handleMissionTaskMove(task.id, task.column);
        }
      } else if (task.status !== "failed") {
        this.failedTaskIds.delete(task.id);
      }

      if (task.overlapBlockedBy) {
        this.overlapBlockedTaskIds.add(task.id);
      } else {
        /*
        FNXC:FileScopeRecovery 2026-10-12-18:53:
        A lease-release receipt is only an overlap-blocker transition, never an execution
        grant. Await startup hydration before testing that transition so a persisted blocker
        cleared after restart wakes once through normal parked-lane admission. An unpause,
        planning completion, or approval release retains its existing edge-triggered wake.
        */
        void (async () => {
          await this.overlapBlockerHydration;
          const overlapBlockerWasCleared = this.overlapBlockedTaskIds.delete(task.id);
          const overlapWakeAlreadyOwned = this.pausedTaskIds.has(task.id)
            || this.planningTaskIds.has(task.id)
            || this.approvalHeldTaskIds.has(task.id);
          if (!overlapBlockerWasCleared || overlapWakeAlreadyOwned) return;

          const overlapParked = await resolveTaskParkedColumns(this.store, task.id, updatedSelectionCache);
          if (
            this.running
            && !task.status
            && !task.paused
            && !task.userPaused
            && overlapParked.wake.has(task.column)
          ) {
            schedulerLog.log(`Task ${task.id} overlap blocker cleared — triggering scheduling`);
            void this.schedule();
          }
        })().catch((error) => {
          schedulerLog.warn(`Failed to resolve overlap-release task parked columns for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }

      // Track pause state transitions for event-driven scheduling on unpause.
      // When a previously-paused task is unpaused in a schedulable column,
      // trigger a scheduling pass immediately instead of waiting for the next
      // poll interval (up to 15 seconds).
      if (task.paused || task.userPaused) {
        this.pausedTaskIds.add(task.id);
      } else if (this.pausedTaskIds.has(task.id)) {
        // Task was paused, now unpaused — trigger scheduling
        this.pausedTaskIds.delete(task.id);
        if (task.userPaused === false && (task.dispatchStormCount != null || task.lastDispatchAt != null || task.executeRequeueLoopCount != null || task.executeRequeueLoopSignature != null)) {
          void this.store.updateTask(task.id, {
            dispatchStormCount: null,
            lastDispatchAt: null,
            executeRequeueLoopCount: null,
            executeRequeueLoopSignature: null,
          }).catch((error) => {
            schedulerLog.warn(`Failed to reset dispatch oscillation state for ${task.id} on unpause: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
        /* FNXC:WorkflowResolvedColumns 2026-07-31-06:35 (fleet): the answer only gates `schedule()`,
           which is async and fire-and-forget, so resolving it properly costs nothing observable. */
        /*
        FNXC:TerminalTaskWrites 2026-09-15-21:41:
        Scheduler listener wakeups resolve lifecycle state asynchronously. Reporting their terminal
        rejection preserves unrelated scheduling and prevents an event-emitter unhandled rejection.
        */
        void (async () => {
          const unpausedParked = await resolveTaskParkedColumns(this.store, task.id, updatedSelectionCache);
          if (this.running && unpausedParked.wake.has(task.column)) {
            schedulerLog.log(`Task ${task.id} unpaused — triggering scheduling`);
            this.requestImmediateSchedule();
          }
        })().catch((error) => {
          schedulerLog.warn(`Failed to resolve unpaused task parked columns for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }

      /*
      FNXC:CodingIdeasWorkflow 2026-07-25-13:10:
      Dispatch the moment planning finishes, instead of waiting out the poll timer.

      This closes the second half of the "started card does nothing" gap. Triage's finalize clears
      `status` in place (it deliberately skips the triage->todo move for plan-in-place workflows), so
      the card becomes dispatchable via a bare task:updated with no task:moved and no pause
      transition — none of the existing event wakes above fire for it. The operator therefore paid
      pollIntervalMs (15s default) for planning to start AND another one for execution to start.

      Same shape as the pausedTaskIds tracker above: remember ids seen mid-planning, then fire once
      on the transition back to a dispatchable state. Guarded on `!task.status` so a planning ->
      failed/awaiting-approval park does not trigger a pointless pass, and on column so a card
      finishing planning somewhere unschedulable is ignored. The immediate request coalesces one
      follow-up when a poll-based pass is already running.
      */
      if (task.status === "planning") {
        this.planningTaskIds.add(task.id);
      } else if (this.planningTaskIds.has(task.id)) {
        this.planningTaskIds.delete(task.id);
        /* FNXC:WorkflowResolvedColumns 2026-07-31-06:35 (fleet): as with the unpause wake above, the
           answer only gates `schedule()`. The `planningTaskIds.delete` stays SYNCHRONOUS — it is the
           edge-trigger bookkeeping, and deferring it would let a second update re-enter this branch. */
        void (async () => {
          const planningParked = await resolveTaskParkedColumns(this.store, task.id, updatedSelectionCache);
          if (
            this.running
            && !task.status
            && !task.paused
            && !task.userPaused
            && planningParked.wake.has(task.column)
          ) {
            schedulerLog.log(`Task ${task.id} finished planning — triggering scheduling`);
            this.requestImmediateSchedule();
          }
        })().catch((error) => {
          schedulerLog.warn(`Failed to resolve planning task parked columns for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }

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
        void (async () => {
          const approvalParked = await resolveTaskParkedColumns(this.store, task.id, updatedSelectionCache);
          if (
            this.running
            && !task.status
            && !task.paused
            && !task.userPaused
            && approvalParked.wake.has(task.column)
          ) {
            schedulerLog.log(`Task ${task.id} plan approval cleared — triggering scheduling`);
            this.requestImmediateSchedule();
          }
        })().catch((error) => {
          schedulerLog.warn(`Failed to resolve approval task parked columns for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }

      if (!this.options.prMonitor) return;
      // DELIBERATE-LITERAL — runtime bridges drop lanes; never replace this unknown fallback with the sync resolver.
      if (eventLanes ? task.column !== eventLanes.review : task.column !== "in-review") return;
      if (!task.prInfo) return;

      // Check if we're already monitoring this task
      const tracked = this.options.prMonitor.getTrackedPrs();
      if (tracked.has(task.id)) {
        this.options.prMonitor.updatePrInfo(task.id, task.prInfo);
        return;
      }

      const repo = getCurrentRepo(this.store.getRootDir());
      if (repo) {
        this.options.prMonitor.startMonitoring(task.id, repo.owner, repo.repo, task.prInfo);
      }
    });

    this.store.on("task:deleted", (task) => {
      this.lastAutoClaimFingerprint.delete(task.id);
      this.overlapBlockedTaskIds.delete(task.id);
      this.options.snapshotManager?.invalidate("task:deleted");
      // RUFU-487 step 1: the deleted card's checkouts are gone or freed; no verdict may outlive them.
      invalidateEmptinessProofsForTask(this.store.getRootDir(), task);
      this.pausedTaskIds.delete(task.id);
      // FNXC:CodingIdeasWorkflow 2026-07-25-13:10: drop planning tracking with the other per-task
      // sets so a deleted-mid-planning id cannot leak or fire a stale wake if the id is reused.
      this.planningTaskIds.delete(task.id);
      this.approvalHeldTaskIds.delete(task.id);
      this.approvalReleasedTaskIds.delete(task.id);
      this.failedTaskIds.delete(task.id);
      this.recentEngineTodoRequeues.delete(task.id);
      this.wasNodeDispatchValidationBlocked.delete(task.id);
      this.wasNodeBlocked.delete(task.id);
      this.wasPermanentAgentUnavailable.delete(task.id);
      this.clearDispatchQueuedReasonMemo(task.id);

      void (async () => {
        try {
          const settings = await this.store.getSettings();
          if (settings.globalPause || settings.enginePaused) {
            return;
          }

          /* FNXC:WorkflowScheduling 2026-08-12-20:00 (RUFU-073): per-deleted-event selection cache. */
          const deletedSelectionCache = new Map<string, { workflowId: string; stepIds: string[] } | undefined>();
          const deletedParked = await resolveTaskParkedColumns(this.store, task.id, deletedSelectionCache);
          /*
          FNXC:WorkflowLifecycleColumns 2026-07-30-20:55:
          A HALF-CONVERTED PAIR, one line apart. The hold read above already resolved its lane while
          the wip read below stayed on the literal, so on a renamed board this dependent sweep saw
          the queued cards and none of the running ones — a dependency held by an in-flight task was
          never reconciled when that task was deleted.

          Two reads of the same board, one resolved and one not, is the shape this program keeps
          finding; that they are adjacent is what makes it easy to miss in review rather than easy to
          catch.
          */
          const deletedWipColumns = await resolveProjectColumnsForRoles(this.store, ["countsTowardWip"]);
          const todoTasks = await this.store.listTasks({ column: deletedParked.hold, slim: true, excludeLog: true });
          // FNXC:LaneRoleReadColumnCollapse 2026-12-16-20:57 (RUFU-1396): one scoped read for the lane group.
          const inProgressTasks = await listTasksAcrossColumns(this.store, deletedWipColumns, { slim: true, excludeLog: true });
          const dependents = [...todoTasks, ...inProgressTasks];
          /* One IR cache for the whole reconciliation, per the caller-owned-cache contract. */
          const deletedDependencyIrCache = new Map<string, WorkflowIr>();

          for (const dependent of dependents) {
            const mentionsDeletedTask = dependent.dependencies.includes(task.id);
            const currentlyBlockedByDeletedTask = dependent.blockedBy === task.id;
            if (!mentionsDeletedTask && !currentlyBlockedByDeletedTask) continue;

            const markerAcceptedByTaskId = settings.mergeRequestContractShadowEnabled === true
              ? new Map(await Promise.all(dependent.dependencies.map(async (depId) => [depId, (await this.store.getCompletionHandoffAcceptedMarker(depId)) !== null] as const)))
              : undefined;
            const dependencyTasks = (await Promise.all(
              dependent.dependencies.map((dependencyId) => this.store.getTask(dependencyId).catch(() => null)),
            )).filter((candidate) => candidate !== null);
            const satisfactionColumnsByTaskId = await resolveDependencySatisfactionColumns(
              this.store,
              dependencyTasks,
              deletedDependencyIrCache,
            );
            const unresolvedDeps = getUnmetSchedulingDependencies(
              dependent,
              [dependent, ...dependencyTasks],
              {
                satisfactionColumnsByTaskId,
                ...(markerAcceptedByTaskId
                  ? {
                    markerAcceptedByTaskId,
                    onParityDiff: (diff: SchedulingDependencyParityDiff) => {
                      this.emitDependencyParityDiff(diff);
                    },
                  }
                  : {}),
              },
            );

            try {
              if (unresolvedDeps.length > 0) {
                const nextBlocker = unresolvedDeps[0]!;
                await this.store.updateTask(dependent.id, {
                  blockedBy: nextBlocker,
                  status: "queued",
                });
                await this.store.logEntry(
                  dependent.id,
                  `Auto-reblocked (FN-5496): unresolved dependency ${nextBlocker} remains after blocker ${task.id} was soft-deleted`,
                );
              } else if (dependent.column === deletedParked.hold) {
                await this.store.updateTask(dependent.id, { blockedBy: null, ...clearBlockedStatusOnly(dependent) });
                await this.store.logEntry(dependent.id, `Auto-unblocked (FN-5496): blocker ${task.id} was soft-deleted`);
              } else {
                await this.store.updateTask(dependent.id, { blockedBy: null });
                await this.store.logEntry(dependent.id, `Auto-unblocked (FN-5496): blocker ${task.id} was soft-deleted`);
              }
            } catch (error) {
              schedulerLog.error(`Failed to reconcile dependent ${dependent.id} for soft-deleted blocker ${task.id}`, error);
            }
          }

          this.requestImmediateSchedule();
        } catch (error) {
          schedulerLog.error(`Failed event-driven soft-delete blocker reconciliation for ${task.id}`, error);
        }
      })().catch((error) => {
        /*
        FNXC:TerminalTaskWrites 2026-09-15-22:07:
        Delete reconciliation has inner isolation for individual dependents, but setup reads may
        still reject. Terminate the event-dispatched promise so no lifecycle listener leaks an
        unhandled rejection while later scheduling events continue.
        */
        schedulerLog.error(`Failed event-driven soft-delete blocker reconciliation for ${task.id}`, error);
      });
    });
  }

  private async isTaskAssigneeAvailable(task: Task): Promise<boolean> {
    if (!task.assignedAgentId) return true;
    if (!this.options.agentStore) return false;
    try {
      const owner = await this.options.agentStore.getAgent(task.assignedAgentId);
      return owner != null && isWorkflowPrincipalEligible(owner);
    } catch {
      return false;
    }
  }

  /**
   * Validate that a task's filesystem state is intact.
   * Checks that the task directory exists and PROMPT.md is present and non-empty.
   * 
   * @param task - The task (id + title) to validate
   * @returns Object with `valid: true` if checks pass, or `valid: false` with a `reason` string if they fail
   */
  private async validateTaskFilesystem(task: Pick<Task, "id" | "title">): Promise<{ valid: boolean; reason?: string }> {
    const id = task.id;
    /*
    FNXC:DuplicateIntake 2026-08-09-01:02:
    A title redirect is available without filesystem capability or PROMPT.md I/O. Refuse it first
    so minimal stores and missing artifacts cannot dispatch a task the operator explicitly marked
    DUPLICATE.

    FNXC:DuplicateIntake 2026-08-23-23:20:
    RESTORED. Wave 18's "behavior-preserving" peel (1cf86baa1c) reverted this parameter back to a
    bare id, which silently dropped both the title-first refusal and the title argument below, so a
    title-only redirect became dispatchable again. `scheduler-explicit-duplicate-marker.test.ts` is
    the guard that caught it.
    */
    const titleRedirect = nonExecutableDuplicateRedirectReason(null, task.title);
    if (titleRedirect) return { valid: false, reason: titleRedirect };
    if (typeof this.store.getTasksDir !== "function") {
      /*
      FNXC:WorkflowScheduling 2026-06-23-11:38:
      Scheduler test fakes and older embedded stores may not expose task-directory helpers. The production TaskStore still enforces task-dir and PROMPT.md validation, but minimal stores should not abort the workflow sweep before lease recovery and node-routing guards run.
      */
      return { valid: true };
    }
    const taskDir = join(this.store.getTasksDir(), id);
    
    // Check if task directory exists
    if (!existsSync(taskDir)) {
      return { valid: false, reason: "missing directory" };
    }
    
    // Check if PROMPT.md exists and has non-empty content
    const promptPath = join(taskDir, "PROMPT.md");
    if (!existsSync(promptPath)) {
      return { valid: false, reason: "missing or empty PROMPT.md" };
    }
    
    try {
      const content = await readFile(promptPath, "utf-8");
      if (!content || content.trim().length === 0) {
        return { valid: false, reason: "missing or empty PROMPT.md" };
      }
      /*
      FNXC:DuplicateIntake 2026-08-01-19:24:
      Non-empty is not enough: a sole `DUPLICATE: FN-####` line is a triage redirect, not a
      plan. Admitting it (FN-8704) fails the graph at `parse` and parks failed WIP in a loop.
      */
      const duplicateOnly = nonExecutableDuplicateRedirectReason(content, task.title);
      if (duplicateOnly) {
        return { valid: false, reason: duplicateOnly };
      }
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      schedulerLog.warn(`PROMPT.md read failed for task dispatch validation (${id}): ${errorMessage}`);
      return { valid: false, reason: "missing or empty PROMPT.md" };
    }
    
    return { valid: true };
  }

  /**
   * The execute lane's durable view, read back from the pass that owns execute dispatch.
   *
   * FN-8453 registered `execute:<projectId>` so the execute lane's ready work would still be visible
   * to a merge or planning admission after the scheduler poll that selected it ended. FN-509 then made
   * that visibility load-bearing for fairness: `admitNext` ranks every provider's candidates through
   * `compareAdmissionCandidates` (queue boost, then age) and lets the OLDEST take the handoff, so a
   * lane that reports nothing cannot be ranked at all — an empty answer is not neutrality, it silently
   * hands every contested slot to whichever lane happens to describe its work best. Since U11 deleted
   * the legacy dispatcher nothing wrote this view at all, which is the regression this card fixes.
   *
   * The three branches are the whole contract, and each says nothing for a different reason:
   * 1. Not running, or a pass in flight → `[]`. `reserveSlot` is asking the SAME question for this
   *    candidate right now, so a nested answer would be a second opinion inside one admission.
   * 2. A pause held the board at the last measurement → `[]`, because an undispatchable card must not
   *    spend another lane's slot.
   * 3. Otherwise → what the last real pass declined at the admission gate, minus any card this lane is
   *    already carrying a handoff for.
   *
   * WHY A PROJECTION AND NOT A LIVE SWEEP. The first draft ran the hold/release sweep here, on the
   * theory that "produced live" must mean "recomputed now". It cannot, and the reason is a deadlock
   * rather than a cost: `admitNext` publishes its `draining` promise BEFORE it awaits its providers, so
   * a sweep run from inside a refresh calls `admitNext` for the same project, which awaits that same
   * `draining` — and a planning admission that asked the execute lane for candidates waits forever.
   * Measured on this card's own fixtures: six tests, all six timing out at 30 s with the coordinator
   * parked in `draining`. So the pass WRITES the view and the provider READS it; freshness is the pass
   * cadence the lane already runs at, which is what "durable view" means, and the read stays free enough
   * to sit inside a serialized admission window beside every other lane's chance at the slot.
   *
   * A carried handoff is deliberately absent from the published list. `admitNext` acquires a host slot
   * for whatever it admits BEFORE it calls `start()`, so re-offering a card that already holds a handoff
   * takes a SECOND slot for one card and nothing ever returns the extra permit — the executor consumes
   * the pre-held registration exactly once. That is the leak this card's own risk note forbids, so a
   * carried card stays invisible to admission and visible to the arithmetic instead: `occupiedCount`
   * counts the reservation it holds, so hiding it from the list cannot over-admit the project. What the
   * lane is carrying stays visible on the ledger's `pendingReservations`, which is where an operator and
   * this file's tests can see an outstanding claim.
   */
  private async refreshExecuteLaneView(_projectId: string): Promise<AdmissionCandidate[]> {
    if (!this.running || this.passInFlight || this.laneBoardPaused) return [];
    const published = (this.sweepResult?.capacityDeclinedCandidates ?? [])
      .filter((candidate) => !this.executeHandoffs.has(candidate.taskId));
    return [...published].sort(compareAdmissionCandidates);
  }

  /**
   * One candidate row for the execute lane's durable view. Boost scope travels with the row
   * (FN-509/FNXC:TaskQueueOrder), and `start` is where the lane records that a DIFFERENT lane's
   * admission call just gave this card capacity it has not dispatched yet — the handoff its own pass
   * must then honour (RUFU-879).
   */
  private executeLaneCandidate(projectId: string, task: Task): AdmissionCandidate {
    const candidate: AdmissionCandidate = {
      taskId: task.id,
      projectId,
      lane: "execute",
      consumesWorktree: true,
      createdAt: task.createdAt,
      // FNXC:TaskQueueOrder 2026-09-17-12:07: Boost scope travels with the candidate.
      column: task.column,
      ...(task.columnMovedAt ? { columnMovedAt: task.columnMovedAt } : {}),
      ...(task.queueBoost ? { queueBoost: task.queueBoost } : {}),
      reserve: () => registerPreHeldExecutorSlot(task.id, this.options.semaphore !== undefined),
      start: async () => {
        /*
        The coordinator registered the reservation and the pre-held executor slot before calling this;
        the lane records that it now OWNS a claim it has not dispatched. The card leaves the published
        view with this: it is no longer work competing for a slot, it is work that already has one, and
        offering it to another lane would cost a second host slot that nothing would ever return.

        No `requestImmediateSchedule()` here, deliberately, though the earlier shape had one. This
        `start` runs inside some OTHER lane's `admitNext`, so kicking a pass from here means a planning
        admission silently launches a full execute pass — unawaited, mid-admission — and on a board big
        enough for a pass to cost seconds, that is seconds of work triggered by a lane that only wanted
        an answer. It also made the lane's own behaviour untestable: the kicked pass raced the test's own
        `schedule()` and lost, so the assertions were reading a pass that was still running. The claim's
        purpose is to hold this card's place in line until the lane's OWN next pass spends it, and that
        next pass is already guaranteed by the cadence plus every event-driven wake the lane listens to.
        */
        this.executeHandoffs.carry(candidate);
        return true;
      },
    };
    return candidate;
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    /*
    FNXC:FileScopeRecovery 2026-10-12-19:09:
    A scheduler restart loses event-local blocker history while durable tasks can still carry an
    overlapBlockedBy receipt. Hydrate that narrow history before later update events so clearing a
    persisted blocker retains its one prompt, normal-admission reevaluation instead of waiting for
    the poll backstop.
    */
    const hydrationGeneration = ++this.overlapBlockerHydrationGeneration;
    this.overlapBlockerHydration = this.store.listTasks({ slim: true, includeArchived: false, startupMemo: true })
      .then((tasks) => {
        if (hydrationGeneration !== this.overlapBlockerHydrationGeneration) return;
        for (const task of tasks) {
          if (task.overlapBlockedBy) this.overlapBlockedTaskIds.add(task.id);
        }
      })
      .catch((error) => {
        schedulerLog.warn(`Failed to hydrate overlap-blocker scheduling state: ${error instanceof Error ? error.message : String(error)}`);
      });

    const interval = this.options.pollIntervalMs ?? 15_000;
    this.activePollMs = interval;
    this.pollInterval = setInterval(() => this.schedule(), interval);
    this.schedule();
    schedulerLog.log(`Started (poll interval: ${interval}ms)`);

    // Wire up MissionAutopilot: set scheduler reference for lazy injection
    // and start watching all missions with autopilotEnabled: true
    if (this.options.missionAutopilot && this.options.missionStore) {
      this.options.missionAutopilot.setScheduler(this);
      const missionStore = this.options.missionStore;
      const missionAutopilot = this.options.missionAutopilot;
      void Promise.resolve(missionStore.listMissions()).then((missions) => {
        for (const mission of missions) {
          if (mission.autopilotEnabled && mission.status !== "complete" && mission.status !== "archived") {
            missionAutopilot.watchMission(mission.id);
          }
        }
      }).catch((error) => schedulerLog.error("Failed to initialize mission autopilot watches:", error));
      this.options.missionAutopilot.start();
    }
  }

  stop(): void {
    this.running = false;
    this.immediateSchedulePending = false;
    /*
    FNXC:PumpGuardOwnership 2026-12-02-10:40 (RUFU-593):
    Drop a wedged pass's claim at the lifecycle boundary. `reset()` aborts the active handle first, so a
    schedule pass that never settled loses its write authority as well as the guard — and the first pass
    after a start() is no longer silently dropped by an owner that stop() had already abandoned. Without
    this the stale-claim-across-restart case the guard's own docstring cites as the reason `reset()` exists
    stayed live for the scheduler, because nothing in production ever called it.
    */
    this.passGuard.reset();
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
      this.activePollMs = null;
    }
    // Stop all PR monitoring when scheduler shuts down
    if (this.options.prMonitor) {
      this.options.prMonitor.stopAll();
    }
    // Stop MissionAutopilot when scheduler shuts down
    if (this.options.missionAutopilot) {
      this.options.missionAutopilot.stop();
    }
    this.unregisterAdmissionProvider?.();
    this.unregisterAdmissionProvider = undefined;
    /*
    FNXC:ConcurrencyAdmission 2026-12-05-01:38 (RUFU-879):
    `stop()` has no pass to end a claim, and the pre-held registrations it leaves behind are process
    state, not instance state: `preHeldExecutorSlots` and the coordinator's reservations outlive this
    scheduler, so a restarted scheduler in the same process would inherit claims for cards it never
    selected. The provider is already unregistered above, so nothing can take a new claim after this.
    */
    this.executeHandoffs.retireAll("stop");
    this.passEndRetiredReservations = 0;
    this.laneBoardPaused = false;
    this.sweepResult = null;
    this.failedTaskIds.clear();
    this.wasNodeBlocked.clear();
    this.wasNodeDispatchValidationBlocked.clear();
    this.wasPermanentAgentUnavailable.clear();
    this.wasDispatchQueuedReasonLogged.clear();
    this.symbolLockRenewalLog.reset();
    this.holdReleaseAbandonLog.reset();
    this.overlapBlockedTaskIds.clear();
    this.overlapBlockerHydrationGeneration += 1;
    this.overlapBlockerHydration = Promise.resolve();
    schedulerLog.log("Stopped");
  }

  /**
   * FNXC:ProjectRuntimeOff 2026-11-07-15:56:
   * Push the project's runtime gate into the scheduler. Closing it stops the poll interval, so
   * the project neither does work nor wakes; an already-running pass is left to finish. Opening
   * it does not restart polling by itself — the runtime lane registry owns arming.
   */
  setRuntimeGate(open: boolean): void {
    this.runtimeGateOpen = open;
    if (!open) this.stop();
  }

  private clearDispatchQueuedReasonMemo(taskId: string): void {
    for (const key of this.wasDispatchQueuedReasonLogged) {
      if (key.startsWith(`${taskId}:`)) {
        this.wasDispatchQueuedReasonLogged.delete(key);
      }
    }
  }

  private async transitionQueuedEpisode(
    task: Task,
    input: { signature: string; blockedBy: string | null; overlapBlockedBy: string | null; action: string },
  ): Promise<boolean> {
    /*
    FNXC:RUFU-075 2026-08-13-03:16:
    The review-lease and dependency overlap-queue writes historically went straight through
    `store.updateTask(…, { status: "queued", …, overlapBlockedBy })`. FN-8785 moved them onto the
    store's atomic `transitionQueuedEpisode` helper (advisory-locked, edge-triggered queue logging).
    A minimal/legacy store that does not implement `transitionQueuedEpisode` (as several scheduler
    test mocks and older store shims do not) must still receive a correct queue write, or the lease
    overlap / dependency block is silently dropped. Mirror the FN-8806 convention already used by
    `executor/dependency-dispatch-gate.ts`: require the method before using it, and fall back to the
    pre-FN-8785 `updateTask` + `logEntry` contract otherwise, so `overlapBlockedBy` reaches the row.
    */
    if (typeof this.store.transitionQueuedEpisode === "function") {
      return (await this.store.transitionQueuedEpisode(task.id, input)).appended;
    }
    await this.store.updateTask(task.id, {
      status: "queued",
      blockedBy: input.blockedBy ?? null,
      overlapBlockedBy: input.overlapBlockedBy ?? null,
    });
    await this.logDispatchQueuedReason(task.id, input.action);
    return true;
  }

  private async logDispatchQueuedReason(taskId: string, reason: string, memoKey?: string): Promise<boolean> {
    const key = `${taskId}:${memoKey ?? reason}`;
    if (this.wasDispatchQueuedReasonLogged.has(key)) {
      return false;
    }

    this.clearDispatchQueuedReasonMemo(taskId);
    this.wasDispatchQueuedReasonLogged.add(key);
    await this.store.logEntry(taskId, reason);
    return true;
  }

  private emitDependencyParityDiff(diff: SchedulingDependencyParityDiff): void {
    void emitBoundedRunAudit(this.store, {
      taskId: diff.taskId,
      agentId: "scheduler",
      runId: generateSyntheticRunId("scheduler", diff.taskId),
      domain: "database",
      mutationType: "merge:dependency-parity-diff",
      target: diff.dependencyId,
      metadata: {
        depId: diff.dependencyId,
        legacyResult: diff.legacySatisfied,
        markerResult: diff.markerSatisfied,
      },
    }, { log: schedulerLog });
  }

  private async emitNodeUnreachableRecoveryAudit(
    task: Task,
    metadata: {
      ownerNodeId: string;
      // Includes FN-4832 online-owner parking (`owner_recovered`) in dispatch handoff audits.
      ownerNodeHealth: "offline" | "error" | "online";
      handoffAction: "park" | "reassign-local" | "reassign-any";
      handoffReason: string;
      decisionPath: "scheduler-handoff-park" | "scheduler-handoff-reassign-local" | "scheduler-handoff-reassign-any";
      newColumn: string;
      dispatchNodeBefore?: string;
      dispatchNodeAfter?: string;
    },
  ): Promise<void> {
    const auditor = createRunAuditor(this.store, {
      runId: generateSyntheticRunId("scheduler", task.id),
      agentId: "scheduler",
      taskId: task.id,
      taskLineageId: task.lineageId,
      phase: "dispatch-owning-node-handoff",
    });

    try {
      await auditor.database({
        type: "task:auto-recover-node-unreachable",
        target: task.id,
        metadata: {
          previousColumn: task.column,
          ...metadata,
        },
      });
    } catch (error) {
      schedulerLog.warn(
        `Task ${task.id} failed to emit node-unreachable auto-recovery audit: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async emitHighOverlapFanoutWarnings(tasks: Task[]): Promise<void> {
    /*
    FNXC:WorkflowLifecycleColumns 2026-07-31-11:10:
    WIRING THE ESCALATION LANES — the option existed and nothing in production filled it.

    `computeBlockerFanoutMap`'s `escalationColumns` was added as an optional resolved answer and this,
    its only production caller, passed nothing. So on a renamed board `shouldEscalate` was false for
    every blocker and the warning below reported a long-standing bottleneck as `temporary` forever.
    The fan-out COUNT was correct throughout, which is what makes it quiet: the message names a real
    problem and mis-states its age.

    FLAT SET, DELIBERATELY, and the limit is worth naming: `escalationColumns` is board-wide, so on a
    board spanning workflows this unions every workflow's active lanes. An id one workflow calls wip
    and another calls something else is therefore treated as active for both. That over-approximates
    in the CHEAP direction here — the cost is a bottleneck warning reading `long-lived` slightly too
    eagerly, never a missed one — and it matches how `terminalColumns`/`reviewColumns` are already
    passed in this file. A per-task answer would need the `classify`-shaped option this module
    documents for the cases where the distinction actually bites.

    One IR cache for the sweep, per the caller-owned-cache contract.
    */
    const escalationIrCache = new Map<string, Awaited<ReturnType<typeof resolveWorkflowIrForTask>>>();
    /* FNXC:WorkflowScheduling 2026-08-12-20:00 (RUFU-073): per-sweep selection cache shared by every
       task in this board-wide fanout loop, so workflow_selection is read once per task per sweep
       (the sweep is one poll pass). Must not outlive the pass — a selection write in a later poll
       is observed on that poll's OWN fresh cache — never a global/infinite LRU. */
    const escalationSelectionCache = new Map<string, { workflowId: string; stepIds: string[] } | undefined>();
    /*
    FNXC:WorkflowSelectionBatching 2026-11-06-21:05 (RUFU-871):
    This sweep runs over EVERY unarchived card, and the loop below awaited one selection read per card, so a
    sweep cost N SELECTs of `task_workflow_selection` — the read-attribution seam recorded 63,210
    `workflowSelection` reads in one 5-minute window on a board with zero running cards. Filling the SAME
    per-sweep cache in one batched read is the fix, and it is the same call this class already makes for the
    scheduling pass 500 lines below; the per-sweep lifetime is untouched, so a selection written between
    sweeps is still observed by the next sweep's own fresh cache.
    */
    await prefetchWorkflowSelections(this.store, tasks.map((task) => task.id), escalationSelectionCache);
    /* Per-task, keyed by id — see the `escalationClassify` note in blocker-fanout.ts. The flat set is
       still built alongside it as the legacy fallback for tasks whose workflow will not resolve. */
    const escalationByTaskId = new Map<string, boolean>();
    const escalationColumns = new Set<string>();
    const holdByTaskId = new Map<string, boolean>();
    const terminalByTaskId = new Map<string, boolean>();
    /*
    FNXC:WorkflowLifecycleColumns 2026-07-31-18:40:
    The REVIEW half was still unwired after the escalation fix, and I only found it by auditing the
    rest of the flat-set class rather than by any guard.

    `computeBlockerFanoutMap` feeds `reviewColumns` to `isStaleBlockedByBlocker`, which decides
    whether a paused or retry-exhausted review blocker still counts as blocking its dependents. This
    call passed `classify`, `escalationClassify` and `escalationColumns` and NOT this one, so that
    half ran on the legacy `{in-review}` while everything beside it was resolved — the
    half-converted-pair shape, inside a call site I had already converted twice.

    Notably my own unwired-parameter guard cannot see it: `reviewColumns` is mentioned in
    `task-priority.ts`, so the name reads as used. That blind spot is documented in the guard's header.
    */
    const blockerReviewColumns = new Set<string>();
    for (const task of tasks) {
      const ir = await resolveWorkflowIrForTask(this.store, task.id, escalationIrCache, escalationSelectionCache).catch(() => undefined);
      if (!ir) continue;
      for (const id of columnsWithFlag(ir, "countsTowardWip")) escalationColumns.add(id);
      for (const id of columnsWithFlag(ir, "mergeOrchestration")) escalationColumns.add(id);
      for (const id of columnsWithFlag(ir, "mergeBlocker")) escalationColumns.add(id);
      for (const id of columnsWithFlag(ir, "humanReview")) escalationColumns.add(id);
      escalationByTaskId.set(task.id, [
        ...columnsWithFlag(ir, "countsTowardWip"),
        ...columnsWithFlag(ir, "mergeOrchestration"),
        ...columnsWithFlag(ir, "mergeBlocker"),
        ...columnsWithFlag(ir, "humanReview"),
      ].includes(task.column));
      for (const id of columnsWithFlag(ir, "mergeOrchestration")) blockerReviewColumns.add(id);
      for (const id of columnsWithFlag(ir, "mergeBlocker")) blockerReviewColumns.add(id);
      for (const id of columnsWithFlag(ir, "humanReview")) blockerReviewColumns.add(id);
      holdByTaskId.set(task.id, columnsWithFlag(ir, "hold").includes(task.column));
      terminalByTaskId.set(
        task.id,
        columnsWithFlag(ir, "complete").includes(task.column),
      );
    }
    const fanoutMap = computeBlockerFanoutMap(tasks, 3, {
      ...(escalationColumns.size > 0 ? { escalationColumns } : {}),
      ...(blockerReviewColumns.size > 0 ? { reviewColumns: blockerReviewColumns } : {}),
      /* Per-task answer where the workflow resolved; the flat set above covers the rest. */
      escalationClassify: (task: Task) => escalationByTaskId.get(task.id) ?? escalationColumns.has(task.column),
      /*
      `classify` is PER TASK, which this module documents as the only correct option on a board
      spanning workflows — and it is required here for a reason the escalation half alone would have
      hidden: `overlapBlockedTodoCount` counts dependents in the HOLD lane, whose flat default is
      `"todo"`. On a renamed board that count was ZERO, so the threshold check below skipped every
      blocker and no warning was emitted AT ALL. Wiring only `escalationColumns` would have fixed the
      long-lived/temporary label on a message that never printed.

      A task whose workflow did not resolve is absent from both maps and falls back to the legacy
      answer, matching the documented default.
      */
      /* DELIBERATE-LITERAL — the unresolvable-workflow default for both halves, reviewed
         2026-07-31-11:10. A task absent from the maps above had no readable workflow, so it keeps
         the answer `computeBlockerFanoutMap` would have given it with no options at all. */
      classify: (task: Task) => ({
        isHold: holdByTaskId.get(task.id) ?? task.column === "todo",
        isTerminal: terminalByTaskId.get(task.id) ?? task.column === "done",
      }),
    });
    const seenBlockers = new Set<string>();

    for (const [blockerId, fanout] of fanoutMap) {
      if (fanout.overlapBlockedTodoCount < HIGH_FANOUT_BLOCKER_TODO_THRESHOLD) continue;
      const state = fanout.escalation ? "long-lived" : "temporary";
      const dedupeKey = `${fanout.overlapBlockedTodoCount}:${state}`;
      seenBlockers.add(blockerId);

      if (this.lastHighOverlapFanoutWarningKey.get(blockerId) === dedupeKey) {
        continue;
      }

      const message = `Overlap bottleneck: ${blockerId} is currently blocking ${fanout.overlapBlockedTodoCount} todo task(s) via blockedBy (${state}).`;
      schedulerLog.warn(message);
      await this.store.logEntry(blockerId, message);
      this.lastHighOverlapFanoutWarningKey.set(blockerId, dedupeKey);
    }

    for (const blockerId of this.lastHighOverlapFanoutWarningKey.keys()) {
      if (!seenBlockers.has(blockerId)) {
        this.lastHighOverlapFanoutWarningKey.delete(blockerId);
      }
    }
  }

  private async rollbackRunningAgentsForQueuedTodoTask(taskId: string): Promise<void> {
    const agentStore = this.options.agentStore;
    if (!agentStore) return;

    const runningAgents = await agentStore.listAgents({ state: "running", includeEphemeral: false });
    const linkedAgents = runningAgents.filter((agent) => agent.taskId === taskId);

    /* FNXC:WorkflowScheduling 2026-08-12-20:00 (RUFU-073): per-invocation selection cache — one read per task even when several agents link to it. */
    const rollbackSelectionCache = new Map<string, { workflowId: string; stepIds: string[] } | undefined>();

    for (const agent of linkedAgents) {
      const activeRun = await agentStore.getActiveHeartbeatRun?.(agent.id);
      /*
      FNXC:WorkflowLifecycleColumns 2026-07-29-17:45 (PR #2518 self-review — CORRECTED):
      The synthetic column here stands for "this task is parked in the backlog",
      which is what `evaluateParkedAgentTaskLink` gates on via
      `isParkedTaskColumn(linkedTask, parkedColumns)`.

      An earlier version of this note claimed the literal made a renamed workflow
      read as UNPARKED and drop a live agent's link. THAT WAS WRONG, and the
      mutation test proved it: the literal passed `{column:"todo"}` together with
      the helper's LEGACY default parked list, so the pair was self-consistent and
      read as parked either way. This conversion is behaviour-NEUTRAL here.

      What is load-bearing is the pair travelling TOGETHER. The dangerous state is
      drift — a resolved column checked against the legacy list (or the reverse),
      which reads as unparked and clears a live agent's link. That invariant, not
      the conversion, is what the agent-link tests pin.
      */
      const rollbackParked = await resolveTaskParkedColumns(this.store, taskId, rollbackSelectionCache);
      const proof = evaluateParkedAgentTaskLink({
        agent,
        linkedTask: { column: rollbackParked.hold } as Pick<Task, "column">,
        activeRun,
        hasActiveAgentExecution: this.options.hasActiveAgentExecution,
        parkedColumns: [rollbackParked.hold, rollbackParked.intake],
      });
      if (proof.shouldPreserveParkedLink) {
        schedulerLog.log(
          `Preserved running agent ${agent.id} for queued ${taskId}; live proof freshRun=${proof.hasFreshRun} activeExecution=${proof.hasActiveExecution}`,
        );
        continue;
      }

      await agentStore.updateAgentState(agent.id, "active");
      await agentStore.syncExecutionTaskLink(agent.id, undefined);
      schedulerLog.log(
        `Cleared stale running agent ${agent.id} after overlap requeue of ${taskId}; file-scope lease remains queued`,
      );
    }
  }

  /**
   * If `newIntervalMs` differs from the currently active timer, restart
   * the `setInterval` so the new cadence takes effect immediately.
   */
  private refreshPollInterval(newIntervalMs?: number): void {
    if (!this.running || !newIntervalMs) return;
    if (newIntervalMs === this.activePollMs) return;

    if (this.pollInterval) {
      clearInterval(this.pollInterval);
    }
    this.activePollMs = newIntervalMs;
    this.pollInterval = setInterval(() => this.schedule(), newIntervalMs);
    schedulerLog.log(`Poll interval updated to ${newIntervalMs}ms`);
  }

  getMissionAutopilot(): import("./missions/mission-autopilot.js").MissionAutopilot | undefined {
    return this.options.missionAutopilot;
  }

  configurePrMonitoring(options: {
    prMonitor?: PrMonitor;
    onClosedPrFeedback?: SchedulerOptions["onClosedPrFeedback"];
  }): void {
    this.options.prMonitor = options.prMonitor;
    this.options.onClosedPrFeedback = options.onClosedPrFeedback;

    if (!options.prMonitor) {
      return;
    }

    /*
    FNXC:WorkflowLifecycleColumns 2026-07-30-20:40 (fleet — PR-monitor startup hydration):
    Startup rehydration of PR monitoring resolves the review lane per task.

    Keyed on `column !== "in-review"`, a renamed board hydrated NOTHING on engine restart: every
    open PR silently stopped being watched, so merges, review comments and closures went unnoticed
    until something else moved the card. The failure is invisible precisely because it is a missing
    background watcher rather than an error.

    This is a one-shot startup pass over an already-fetched list, and it is already off the hot path
    (`void ... .then(...)`), so a per-task resolution with a shared IR cache costs one read per
    distinct workflow. Fail-soft: an unresolvable workflow falls back to the legacy literal via
    `isReviewColumnRole`'s documented no-metadata behaviour rather than dropping the watcher.
    */
    // FNXC:ListTasksExcludeLog 2026-10-12-16:20 (RUFU-615 tranche 4): this scan never reads task log or markers (no non-logger `.log` token in the file), so `slim` must not pay for hydrating the whole board's log. See list-tasks-slim-excludes-log.test.ts.
    void this.store.listTasks({ slim: true, includeArchived: false, startupMemo: true, excludeLog: true })
      .then(async (tasks) => {
        const repo = getCurrentRepo(this.store.getRootDir());
        if (!repo) return;

        const hydrationIrCache = new Map<string, WorkflowIr>();
        /* FNXC:WorkflowScheduling 2026-08-12-20:00 (RUFU-073): per-hydration-pass selection cache shared by
           every task in the startup PR-hydration sweep, so workflow_selection is read once per task
           per pass. Fresh for the pass, discarded at its end — a selection write in a later pass is
           observed there, never a global/infinite LRU. */
        const hydrationSelectionCache = new Map<string, { workflowId: string; stepIds: string[] } | undefined>();
        for (const task of tasks) {
          if (!task.prInfo) continue;
          let flags: ColumnRoleTraitFlags | undefined;
          try {
            const ir = await resolveWorkflowIrForTask(this.store, task.id, hydrationIrCache, hydrationSelectionCache);
            const column = (ir as WorkflowIrV2).columns?.find((candidate) => candidate.id === task.column);
            if (column) flags = resolveColumnFlags(column);
          } catch {
            // Unresolvable workflow: `isReviewColumnRole` falls back to the legacy id below.
          }
          if (!isReviewColumnRole(flags, task.column)) continue;
          options.prMonitor!.startMonitoring(task.id, repo.owner, repo.repo, task.prInfo);
        }
      })
      .catch((err) => {
        schedulerLog.error("Failed to hydrate PR monitoring from existing in-review tasks:", err);
      });
  }

  /**
   * Resolve the base branch for a task being started.
   *
   * Checks explicit dependencies and implicit `blockedBy` for an in-review
   * task with an unmerged branch. Returns the git branch name to start from,
   * or `null` if the task should start from HEAD (default).
   *
   * Priority: explicit dep in-review (first with worktree) > blockedBy in-review.
   *
   * FNXC:WorkflowLifecycleColumns 2026-07-30-20:40 (fleet — scheduler base-branch stacking):
   * `isReviewColumn` is a REQUIRED resolved answer, not an optional one with a literal default.
   *
   * This decides whether a starting task stacks its branch on a predecessor still in review. Keyed
   * on the literal, a renamed board resolved every predecessor as "not in review" and the task
   * started from HEAD instead of from its dependency's branch — so the dependent silently rebuilt
   * work its predecessor had already done, and the first merge of the two conflicted. That is a
   * quiet wrong answer, not a crash, which is why it would survive unnoticed.
   *
   * Required rather than optional because this method has exactly ONE caller, inside
   * `runHoldReleaseSweepPass`, which has already resolved per-task trait flags for the whole board.
   * An optional parameter with a literal default would let a future caller reintroduce the bug by
   * omission; making it required means the compiler asks the question.
   */
  private resolveBaseBranch(
    task: Task,
    allTasks: Task[],
    isReviewColumn: (candidate: Task) => boolean,
  ): string | null {
    // Check explicit dependencies for review-lane tasks with worktrees
    for (const depId of task.dependencies) {
      const dep = allTasks.find((t) => t.id === depId);
      if (dep && isReviewColumn(dep) && dep.worktree && taskHoldsUnmergedCheckout(dep)) {
        return resolveTaskWorkingBranch(dep);
      }
    }

    // Check implicit blockedBy for a review-lane task with worktree
    if (task.blockedBy) {
      const blocker = allTasks.find((t) => t.id === task.blockedBy);
      if (blocker && isReviewColumn(blocker) && blocker.worktree && taskHoldsUnmergedCheckout(blocker)) {
        return resolveTaskWorkingBranch(blocker);
      }
    }

    return null;
  }

  /**
   * Delegates to the module-level {@link pathsOverlap} for testability.
   */
  private pathsOverlap(a: string[], b: string[]): boolean {
    return pathsOverlap(a, b);
  }

  /**
   * Reserve the worktree path a task will use before it enters in-progress.
   * This prevents tasks from appearing active without an assigned worktree.
   */
  private planWorktreePath(task: Task, settings: Partial<Settings>): string | null {
    // Workspace tasks acquire their configured child worktrees at graph/planning entry; never
    // publish a singular coordinator path that points at the non-Git workspace root.
    if (task.repositoryScope?.confirmedBy === "workspace") return null;
    return planTaskWorktreePath(task, this.store.getRootDir(), undefined, settings);
  }

  /**
   * Request an event-driven pass without losing a wake that arrives during an active pass.
   *
   * FNXC:OverlapScheduling 2026-09-07-14:23:
   * A terminal move can wake the scheduler before completion fan-out commits its overlap clear.
   * Preserve one coalesced follow-up request until the active pass finishes so the post-commit wake
   * observes durable state, while `stop()` cancels pending work and normal pause guards remain authoritative.
   */
  requestImmediateSchedule(): void {
    if (!this.running) return;
    if (this.passInFlight) {
      this.immediateSchedulePending = true;
      return;
    }
    void this.schedule();
  }

  /**
   * Run one scheduling pass.
   *
   * Uses a re-entrance guard (`passGuard`, read as `passInFlight`) to prevent overlapping
   * passes. Because `schedule()` is async but triggered by `setInterval`,
   * a slow pass could still be running when the next interval fires.
   * Without the guard, two passes would snapshot the same task list and
   * both could start tasks whose file scopes overlap — defeating the
   * overlap detection that relies on `inProgressScopes` being accurate.
   */
  /**
   * Describe a stuck scheduling pass for the watchdog warning.
   *
   * FNXC:SchedulerPassPhase 2026-10-29-20:05 (RUFU-823): extracted from the warn call so the
   * operator-facing sentence is assertable as one string and so identity + phase cannot be dropped by
   * a later edit to the log call. Follows the RUFU-372 rule: a stall must name the thing that stalled,
   * not only that something stalled.
   */
  private describeStuckPass(stuckMs: number): string {
    return (
      `schedule watchdog: previous pass still marked in-flight after ${Math.round(stuckMs / 1000)}s `
      + `(project=${this.store.getRootDir()} leg=${this.schedulingPhase}) `
      + `— forcing the guard open so dispatch resumes`
    );
  }

  /**
   * Record a forced-open stall as a durable run-audit row.
   *
   * FNXC:SchedulerPassPhase 2026-10-30-13:58 (RUFU-830): extracted from the guard branch so the emit
   * shape and its sink-health behavior are assertable without holding a scheduling pass open for ten
   * minutes. Deliberately fire-and-forget through the bounded seam: telemetry must never delay, fail,
   * or reorder the dispatch decision that follows it.
   */
  private reportStuckPass(stuckMs: number): void {
    const projectId = this.store.getProjectId() ?? "unknown-project";
    void emitBoundedRunAudit(this.store, {
      agentId: "scheduler",
      runId: generateSyntheticRunId("pass-stall", projectId),
      domain: "database",
      mutationType: "scheduler:pass-stalled",
      target: projectId,
      metadata: {
        leg: this.schedulingPhase,
        inFlightMs: Math.round(stuckMs / 1000) * 1000,
        thresholdMs: STUCK_PASS_GUARD_MS,
        outcome: "guard-forced-open",
      },
    });
  }

  /*
  FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593):
  Same three dispositions the triage poll now has: a pass still marking progress drops; a pass whose
  progress has been frozen past STUCK_PASS_GUARD_MS logs the historical attribution sentence and the
  durable `scheduler:pass-stalled` row and is superseded (the fuse); a pass past its own deadline is
  force-opened deterministically with its write authority revoked. The audit row and the 600 s threshold
  are unchanged — RUFU-830's durable record and RUFU-823's leg attribution both stay exactly where they
  were, and no second stall event is introduced.
  */
  /**
   * Label the leg this pass is standing in, for `describeStuckPass()` and the `scheduler:pass-stalled`
   * row, and stamp the guard's progress clock so a pass doing honest slow work is never force-opened.
   *
   * FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593): the generation check is not decoration. The
   * guard ignores a stale handle's `markProgress`; if the operator-visible label were written
   * unconditionally, a superseded pass could keep relabelling — and clearing — the leg a *successor*
   * reports, which is how "which board, which leg" becomes unrecoverable again.
   */
  private markPassPhase(handle: GuardHandle, phase: SchedulePassPhase): void {
    if (this.passGuard.activeHandle()?.generation !== handle.generation) return;
    this.schedulingPhase = phase;
    this.passGuard.markProgress(handle, phase);
  }

  async schedule(): Promise<void> {
    if (!this.running) return;
    /*
    FNXC:ProjectRuntimeOff 2026-11-07-15:56:
    The pass entry is the enforcement boundary for a project whose runtime was unloaded while
    the process stayed up: the NEXT pass returns here before its first store read, while a pass
    already inside the body is never interrupted. `start()` already cleared the poll interval when the
    gate closed, so this is the belt for event-driven wakes, not the source of wakeups.

    RUFU-593 keeps this check BEFORE the claim: a gated project must not consume the guard at all, so a
    later pass for the same project is not blocked behind a pass that never read anything.
    */
    if (!this.runtimeGateOpen) return;
    let passRan = false;
    try {
      await runGuardedPass<void>({
      guard: this.passGuard,
      ownerLabel: "schedule-pass",
      deadlineMs: SCHEDULE_PASS_DEADLINE_MS,
      watchdogMs: STUCK_PASS_GUARD_MS,
      onFuse: ({ stuckMs }) => {
        schedulerLog.warn(this.describeStuckPass(stuckMs));
        /*
        FNXC:SchedulerPassPhase 2026-10-30-13:58 (RUFU-830): the log line alone is not a record. Measured
        the same day RUFU-828 shipped: the process log at /tmp/fusion-prod-20261006.log lost everything
        before 13:53 in place (same inode, truncated), which erased 66 force-open readings, 3 465 pass
        durations and all 13 leg attributions from disk. The stall is therefore also written as a durable
        run-audit row through the FN-9175 bounded seam, so telemetry cannot become a lifecycle dependency
        and an absent, throwing, or hanging sink cannot block dispatch. Metadata is fixed-enum + counts
        only: no root path, no task list, no error text.
        */
        if (!this.stallReportedForPass) {
          this.stallReportedForPass = true;
          this.reportStuckPass(stuckMs);
        }
      },
      warn: (message) => schedulerLog.warn(message),
      body: (handle) => {
        passRan = true;
        return this.runSchedulePass(handle);
      },
      });
    } finally {
      /*
      FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593):
      The pending-wake replay moved out of the pass's own `finally` to AFTER the guard is released. Replaying
      it inside the body meant `requestImmediateSchedule()` saw this same pass still holding the guard and set
      the pending flag again instead of dispatching — a wake consumed by the pass that was about to finish.

      It stays a `finally`, and `passRan` is set by the body factory rather than read off the outcome, because
      `runGuardedPass` re-throws a failing pass: a pass that threw must still deliver the wake it was asked to
      re-check, exactly as the pre-refactor `finally` did, and the guard is already released by then either way.
      */
      if (passRan && this.running && this.immediateSchedulePending) {
        this.immediateSchedulePending = false;
        void this.schedule();
      }
    }
  }

  /** One scheduling pass. `handle` carries this pass's write authority and progress clock. */
  private async runSchedulePass(handle: GuardHandle): Promise<void> {
    this.markPassPhase(handle, "board-read");
    this.stallReportedForPass = false;

    try {
      /*
      FNXC:ListTasksDeriveOptOut 2026-09-08-23:08 (RUFU-201 — schedule() tick read):
      This board read feeds three consumers, all of which read persisted columns only:
      `recoverIdleSemaphoreLeak` (id, column, status, paused, userPaused, workflowStepResults,
      externalBlock), `renewActiveMissionSymbolLocks` (id, column, declaredSymbols, missionId,
      sliceId), and `runHoldReleaseSweepPass` (id, column, status, priority, createdAt, dependencies,
      deletedAt, overlapBlockedBy, workspaceWorktrees, worktree, branch). `workflowStepResults` is a
      real slim-selected column and `columnCountsTowardWip` is caller-side enrichment that is
      undefined in both modes, so neither is affected. Greps for the derived-badge fields across
      `scheduler.ts`, `concurrency/concurrency.ts`, and `core/src/tasks/*` return no matches. The 10
      fields the derivation block writes are all UI-only, so the derivation is provably waste here.

      `startupMemo: false` pre-dates RUFU-201 and stays: this is the read that gates todo→in-progress
      graduation, so it must not act on a snapshot an out-of-process writer already invalidated. See the
      corrected rationale at the post-sweep re-read below.
      */
      /* FNXC:TaskLogProjections 2026-10-10-20:15 (RUFU-615): the field audit above is the whole
         justification — none of the ten listed fields is `log`, so the dispatch sweep stops selecting
         it. Measured 372 ms → 206 ms median on a 2 417-row board. */
      let tasks = await readSchedulerBoardRows(this.store);
      let settings = await this.store.getSettings();
      /*
      FNXC:ConcurrencyAdmission 2026-12-05-01:38 (RUFU-879): recorded here, at the one read every pass
      path performs, so the pause arms below that return early still leave the flag current for the
      admission provider. See `laneBoardPaused` for why the provider may not read the store itself.
      */
      this.laneBoardPaused = settings.globalPause === true || settings.enginePaused === true;
      this.idleSemaphoreLeakCandidateSince = recoverIdleSemaphoreLeak(
        this.options.semaphore,
        tasks,
        "scheduler",
        this.idleSemaphoreLeakCandidateSince,
        this.options.getInFlightTopLevelCount?.() ?? 0,
      );

      // Refresh the poll interval if the persisted setting has changed
      this.refreshPollInterval(settings.pollIntervalMs);

      this.markPassPhase(handle, "mission-symbol-locks");
      await this.renewActiveMissionSymbolLocks(tasks);

      // Global pause (hard stop): halt all scheduling activity
      if (settings.globalPause) {
        if (!this.wasGlobalPaused) {
          schedulerLog.warn("⚠ Global pause active — scheduling halted. To resume: set globalPause to false in settings.");
          this.wasGlobalPaused = true;
        }
        return;
      }
      if (this.wasGlobalPaused) {
        schedulerLog.log("Global pause cleared — scheduling resumed");
      }
      this.wasGlobalPaused = false;

      // Engine paused (soft pause): halt new work dispatch, but let agents finish
      if (settings.enginePaused) {
        if (!this.wasEnginePaused) {
          schedulerLog.warn("⚠ Engine paused — scheduling halted (in-flight agents continue). To resume: set enginePaused to false.");
          this.wasEnginePaused = true;
        }
        return;
      }
      if (this.wasEnginePaused) {
        schedulerLog.log("Engine pause cleared — scheduling resumed");
      }
      this.wasEnginePaused = false;

      const heartbeatIntervalMs = Math.max(1, settings.pollIntervalMs ?? 15_000);
      if (Date.now() - this.lastHeartbeatWriteMs >= heartbeatIntervalMs) {
        /*
        FNXC:TaskTiming 2026-06-25-00:00:
        Persist a throttled engineLastActiveAt heartbeat only while the engine is unpaused so process-down wall-clock can be excluded from in-progress task active time after restart without per-tick DB churn.
        */
        await this.store.updateSettings({ engineLastActiveAt: new Date().toISOString() });
        this.lastHeartbeatWriteMs = Date.now();
      }

      // ── U6: hold/release sweep ─────────────────────────────────────────────
      /*
      FNXC:WorkflowScheduling 2026-06-23-10:32:
      Workflow columns graduated from Experimental and are now the scheduler's only dispatch model. The hold/release sweep owns todo→in-progress pickup, so do not fall through into the legacy pull-from-todo dispatcher after the sweep runs.
      */
      if (shouldRunWorkflowColumnScheduler(settings)) {
        this.markPassPhase(handle, "hold-release-sweep");
        const pass = await this.runHoldReleaseSweepPass(tasks, settings, {
          fence: handle.fence,
          markProgress: (phase) => this.markPassPhase(handle, phase),
        });
        /*
        FNXC:ConcurrencyAdmission 2026-12-05-01:38 (RUFU-879):
        The sweep result IS the execute lane's durable view between passes. A pass that died keeps the
        previous view: "the last sweep crashed" and "no execute work is waiting" are different facts, and
        overwriting the view with an empty one on a crash is how a lane goes invisible exactly when the
        operator is most likely to ask.
        */
        if (pass) this.sweepResult = pass;
        /*
        FNXC:ListTasksDeriveOptOut 2026-09-08-23:08 (RUFU-201 — post-sweep re-read):
        This re-read feeds only `emitHighOverlapFanoutWarnings` → `computeBlockerFanoutMap`, which reads
        id, column, dependencies, and blockedBy (`blocker-fanout.ts`); the reporters re-query the store
        themselves. `derive: false` is therefore safe.

        FNXC:StartupSlimListMemo 2026-09-09-02:04 (RUFU-201, correction — the real reason `startupMemo: false` stays):
        An earlier draft of this note claimed a move invalidates the snapshot only "as a side effect
        nothing guards". That was wrong on both halves and is corrected rather than left in place.
        In-process, a move invalidates the snapshot at a deliberate seam, not an incidental one: every
        lane-changing `moveTask` writes `task.json` through `writeTaskJsonFileImpl`, which clears the
        memo unconditionally (`moves.ts`; the same-column backend-handoff early return touches no
        board-visible field, so it needs no invalidation), and the complete-lane arm additionally emits
        `task:updated` (`moves.ts`) — an event the memo listens to. The move coupling is now named by a
        test (`list-tasks-derive-optout.pg.test.ts`), beside the existing `updateTask` event arm.

        The gap that does remain is cross-process only: the subscription is in-process, so a second
        engine, the CLI, or a mesh peer writing the shared database emits nothing here and the 15 s TTL
        becomes the sole bound. This tick's board read gates todo→in-progress graduation, where a card
        another process already moved means a double dispatch, so both tick reads keep a
        guaranteed-fresh read instead of inheriting that ceiling.
        */
        this.markPassPhase(handle, "post-sweep-reread");
        // FNXC:TaskLogProjections 2026-10-10-20:15 (RUFU-615): the post-sweep re-read keeps the SAME
        // read shape as the pass above, so the two comparisons see the same fields.
        tasks = await readSchedulerBoardRows(this.store);
        tasks = await revalidateFileScopeLeaseReleases(this.store, tasks);
        settings = await this.store.getSettings();
        await this.emitHighOverlapFanoutWarnings(tasks);

        this.markPassPhase(handle, "advisory-reporters");
        const staleWarningWindows = [settings.staleInProgressWarningMs, settings.staleInReviewWarningMs]
          .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
        const minWarningMs = staleWarningWindows.length > 0 ? Math.min(...staleWarningWindows) : 0;
        if (minWarningMs > 0 && Date.now() - this.lastStaleTaskReportAt >= minWarningMs) {
          try {
            await this.staleTaskReporter.report();
            this.lastStaleTaskReportAt = Date.now();
          } catch (error) {
            schedulerLog.warn("Stale task reporter failed", error);
          }
        }

        if (settings.backlogPressureAlertEnabled !== false && Date.now() - this.lastBacklogPressureReportAt >= 60_000) {
          try {
            await this.backlogPressureReporter.report();
          } catch (error) {
            schedulerLog.warn("Backlog pressure reporter failed", error);
          } finally {
            this.lastBacklogPressureReportAt = Date.now();
          }
        }

        if (Date.now() - this.lastUnlinkedMissionsAdvisoryReportAt >= 60_000) {
          try {
            await this.unlinkedMissionsAdvisoryReporter.report();
          } catch (error) {
            schedulerLog.warn("Unlinked missions advisory reporter failed", error);
          } finally {
            this.lastUnlinkedMissionsAdvisoryReportAt = Date.now();
          }
        }
        return;
      }
    } catch (err) {
      if (err instanceof GuardSupersededError) {
        schedulerLog.warn("schedule pass abandoned: its pass deadline had already revoked its write authority");
        return;
      }
      schedulerLog.error("Scheduling error:", err);
    } finally {
      /*
      FNXC:SchedulerPassPhase 2026-10-29-20:05 (RUFU-823): before this existed the pass emitted no
      duration at all, so "is 600 s of in-flight a leak, or honest work on a 2 417-row board" was
      unanswerable from the log. One bounded line per SLOW pass (not per tick) names the project and the
      wall clock. SLOW_SCHEDULE_PASS_LOG_MS keeps healthy passes silent so this cannot flood.

      RUFU-593: the clock now comes from the guard, which still reports this pass's own claim instant —
      the wrapper releases the guard after this `finally` runs. The guard fields this pass used to clear
      by hand (`scheduling`, `schedulingSince`) are released by the wrapper, owner-checked.
      */
      const since = this.passGuard.state.since;
      const passMs = since > 0 ? Date.now() - since : 0;
      this.markPassPhase(handle, "idle");
      /*
      FNXC:ConcurrencyAdmission 2026-12-05-01:38 (RUFU-879): the pass-end belt.
      A handoff this pass did not dispatch ends HERE, in the pass that received it. Sitting anywhere
      earlier is what makes the difference observable: this `finally` is the one place that runs on the
      normal path, on both pause early returns, and on a sweep that threw, so "an unused claim returns
      its reservation and its host slot inside the pass that failed to use it" needs no other owner.
      It also has to run BEFORE the immediate-schedule drain (which RUFU-593 moved to after the guard
      release in `schedule()`), or a claim would be carried into a second pass and the operator would
      see a card hold capacity across two passes for no reason.
      */
      this.passEndRetiredReservations = this.executeHandoffs.retireAll("pass-end");
      if (this.sweepResult) {
        this.sweepResult = { ...this.sweepResult, retiredReservations: this.passEndRetiredReservations };
      }
      this.passEndRetiredReservations = 0;
      if (passMs >= SLOW_SCHEDULE_PASS_LOG_MS) {
        schedulerLog.log(
          `schedule pass finished in ${Math.round(passMs / 1000)}s (project=${this.store.getRootDir()})`,
        );
      }
    }
  }

  /**
   * U6: run one hold/release sweep pass, wiring the scheduler's semaphore +
   * worktree allocation into the reservation-first ordering (KTD-10). Failures
   * are isolated so a sweep error never breaks the scheduling pass.
   */
  /**
   * FNXC:MissionSymbolAdmission 2026-07-19-22:04:
   * Active implementation follows the workflow `countsTowardWip` trait, so renamed
   * and multi-WIP workflows keep their declared symbols exclusively held.
   */
  private async renewActiveMissionSymbolLocks(tasks: Task[]): Promise<void> {
    /*
    FNXC:SweepSelectionBatching 2026-11-01-23:20 (RUFU-312 step 3):
    This renewal pass runs over EVERY board card the scheduler holds, and each card asked the workflow
    resolver for its own selection and IR. Both reads are per-workflow facts, so the pass issued one
    `task_workflow_selection` SELECT plus one definition read per card — on a single-workflow board that is the
    same question asked N times, and it is the shape production measured as 82-131 concurrent identical
    selection SELECTs with 0 tasks executing.

    The batch read is the sweep's own, and its caches are swept-owned: a selection cache lives for exactly one
    pass because a selection write invalidates lane state and the next pass must observe it (same reasoning as
    `resolveDependencySatisfactionColumns` above). Prefetch collapses the selection reads to one query for the
    whole pass, and the IR cache collapses definition reads to one per DISTINCT workflow instead of one per
    card. A card whose selection cannot be prefetched still resolves — the resolver falls back to a single read
    and keeps the documented `in-progress` fallback below if even that fails.
    */
    const irCache = new Map<string, WorkflowIr>();
    const selectionCache: WorkflowSelectionCache = new Map();
    await prefetchWorkflowSelections(this.store, tasks.map((task) => task.id), selectionCache);
    for (const task of tasks) {
      /* DELIBERATE-LITERAL — seeds the trait resolution immediately below, which overwrites it
         whenever the workflow resolves; the literal survives only as the documented fallback for an
         unresolvable workflow. Reviewed 2026-07-30-20:40. */
      let isImplementationColumn = task.column === "in-progress";
      try {
        const ir = await resolveWorkflowIrForTask(this.store, task.id, irCache, selectionCache);
        const column = (ir as WorkflowIrV2).columns?.find((candidate) => candidate.id === task.column);
        if (column) isImplementationColumn = resolveColumnFlags(column).countsTowardWip === true;
      } catch {
        // Preserve the legacy in-progress fallback if workflow resolution is unavailable.
      }
      if (!isImplementationColumn) continue;
      // TaskStore normalizes durable declarations on write; renewal deliberately
      // reads that field rather than the prompt so an explicit declaration clear
      // can never recreate a lock.
      const symbols = [...new Set((task.declaredSymbols ?? []).filter((symbol): symbol is string => typeof symbol === "string" && symbol.trim().length > 0))];
      if (symbols.length === 0) continue;

      // A direct mission/slice link is sufficient for renewal. Feature-only links
      // are resolved through the store when available, without re-evaluating
      // approval: a running owner retains its admission lease until transition release.
      let missionLinked = Boolean(task.missionId || task.sliceId);
      if (!missionLinked && this.options.missionStore) {
        try {
          missionLinked = Boolean(await this.options.missionStore.getFeatureByTaskId(task.id));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.symbolLockRenewalLog.logOnce(
            schedulerLog,
            task.id,
            `lineage-lookup-failed:${message}`,
            `Symbol-lock renewal lineage lookup failed for ${task.id}: ${message}`,
            "warn",
          );
          continue;
        }
      }
      if (!missionLinked) continue;

      /*
      FNXC:EngineDiagnostics 2026-08-10-17:13:
      Renewal re-runs every poll for every implementation-column task that declares symbols, and a LOST lock never
      recovers by renewing — `renewSymbolLocks` reports the same `lost` set on every subsequent pass, so the warning and
      its `logEntry` companion repeated forever: log-pane spam plus an unbounded activityLog append for a stuck task.
      Report a lost set (and a persistent renewal error) once per task per distinct signature — a changed set of lost
      symbols or a new error message is a real transition and reports again — and clear the memo on a clean renewal so a
      later loss is reported afresh. The `logEntry` write is gated on the SAME first-occurrence decision, so the task's
      activity log records the transition rather than one row per poll.
      */
      try {
        const result = await this.store.renewSymbolLocks(symbols, task.id, SYMBOL_LOCK_LEASE_MS);
        if (result.lost.length > 0) {
          const lost = [...result.lost].sort();
          const appended = this.symbolLockRenewalLog.logOnce(
            schedulerLog,
            task.id,
            `lost:${lost.join(",")}`,
            `Symbol-lock renewal lost ownership for ${task.id}: ${result.lost.join(", ")}`,
            "warn",
          );
          if (appended) {
            await this.store.logEntry(task.id, `symbol-lock renewal lost: ${result.lost.join(", ")}`);
          }
        } else {
          this.symbolLockRenewalLog.clear(task.id);
        }
      } catch (error) {
        // Do not abort capacity admission for unrelated tasks; the durable expiry
        // and self-healing reconciliation remain the crash-safe backstop.
        const message = error instanceof Error ? error.message : String(error);
        this.symbolLockRenewalLog.logOnce(
          schedulerLog,
          task.id,
          `renewal-failed:${message}`,
          `Symbol-lock renewal failed for ${task.id}: ${message}`,
          "warn",
        );
      }
    }
  }

  private async runHoldReleaseSweepPass(tasks: Task[], settings: Settings, authority: SchedulePassAuthority): Promise<HoldReleaseSweepPassResult | null> {
    // Re-arm the one-line-per-wedge announcement: this pass holds its authority, so the NEXT revocation
    // is a real transition again (see `holdReleaseAbandonLog`).
    if (!authority.fence.isRevoked()) this.holdReleaseAbandonLog.clear("hold-release-sweep");
    /*
    FNXC:ConcurrencyAdmission 2026-12-05-01:38 (RUFU-879):
    The pass-level record of what the admission gate refused. It is collected HERE rather than inside
    `runHoldReleaseSweep` because the refusal that defines it lives in this file's `reserveSlot` closure:
    the sweep's own pre-gates (`downstream-full`, `awaiting-planning`, dependency and pause arms) never
    ask the coordinator, and a card they turned away is not an admission-gate decliner. Folding that
    wider population in would advertise cards the pass had not even priced.
    */
    const capacityDeclined: string[] = [];
    const capacityDeclinedCandidates: AdmissionCandidate[] = [];
    /*
    FNXC:ConcurrencyAdmission 2026-12-05-01:38 (RUFU-879):
    Revalidate carried handoffs at the head of the pass, against the board rows this pass already holds
    — a pass that re-ranks a card it already holds a claim for would take a second host slot for it, and
    a claim for a card that is gone, parked, or already moved has no chance of being honoured by this
    pass, so it must stop counting before this pass prices capacity. This is the only place a handoff is
    revalidated, because it is the only place a board is read for free: the admission provider cannot
    read the store (`laneBoardPaused` explains why) and a paused board never reaches this line — the two
    pause arms return first, and their `finally` ends every claim outright, which strictly dominates
    anything a per-card revalidation could have decided.
    */
    // RUFU-879: carried-handoff revalidation moved below the pass's own resolved column predicates.
    let lastPassResult: HoldReleaseSweepPassResult | null = null;
    try {
      // FNXC:CapacityModel 2026-07-28-11:35: null = worktrees are not a capacity
      // dimension for this project (worktreeLimitEnabled false), NOT unlimited.
      /* FNXC:CapacityModel 2026-08-21-15:25: live project settings are authoritative;
       * scheduler boot options remain fallback-only when a setting is absent. */
      const capacitySettings = {
        ...this.options,
        ...settings,
      };
      const maxWorktrees = resolveWorktreeCapacityLimit(capacitySettings);
      const maxConcurrent = resolveMaxConcurrentSetting(capacitySettings);
      const activeTaskLimit = resolveAgentCapacityLimit(capacitySettings);
      /*
      FNXC:WorkflowScheduling 2026-07-19-02:35 (U4/KTD-9):
      Count active WIP reservations by the `wip` trait, not the literal
      "in-progress" column, so a renamed or multi-`wip` workflow reserves against
      the right pool. For the default workflow (in-progress is the sole wip column)
      this is byte-identical to the prior literal count. IRs are resolved once per
      workflow via the cache; a resolution failure falls back to the legacy literal
      so the sweep never crashes on a bad IR.

      FNXC:WorkflowScheduling 2026-07-19-12:40 (PR #2335 review):
      Batched to avoid N sequential DB round-trips per sweep: the per-task
      selection lookups run concurrently, each DISTINCT workflow's IR is resolved
      once (wip column-flag map per workflow), and the WIP count itself is a
      synchronous filter — mirroring the U6 trait→columnIds expansion pattern in
      workflow-lifecycle-traits. Byte-compat is preserved: a missing/failed
      selection maps to `builtin:coding` (same IR resolveWorkflowIrForTask would
      use), and a column absent from the resolved IR (or a failed/non-v2 IR)
      falls back to the legacy literal "in-progress" check per task.
      */
      const wipIrCache = new Map<string, WorkflowIr>();
      // FNXC:WorkflowScheduling 2026-08-09-06:07: Share this pass-local selection cache with the hold sweep and reservation path; a persistent cache would hide mutable selection writes.
      const selectionCache = new Map<string, { workflowId: string; stepIds: string[] } | undefined>();
      const workflowIdByTaskId = new Map<string, string>();
      const taskIds = [...new Set(tasks.map((task) => task.id))];
      try {
        if (this.store.getTaskWorkflowSelectionsAsync) {
          const selections = await this.store.getTaskWorkflowSelectionsAsync(taskIds);
          for (const taskId of taskIds) selectionCache.set(taskId, selections.get(taskId));
        } else {
          await Promise.all(taskIds.map(async (taskId) => {
            try { selectionCache.set(taskId, await this.store.getTaskWorkflowSelectionAsync(taskId)); } catch { /* default below */ }
          }));
        }
      } catch {
        // FNXC:WorkflowScheduling 2026-08-09-08:16: a batch transport failure
        // must retain the legacy per-task retry path. Defaulting the entire pass
        // merges distinct capacity pools before the sweep can retry each row.
        await Promise.all(taskIds.map(async (taskId) => {
          try { selectionCache.set(taskId, await this.store.getTaskWorkflowSelectionAsync(taskId)); } catch { /* default below */ }
        }));
      }
      for (const task of tasks) workflowIdByTaskId.set(task.id, selectionCache.get(task.id)?.workflowId ?? "builtin:coding");
      /*
      FNXC:WorkflowResolvedColumns 2026-07-30-15:40 (fleet conversion, scheduler.ts):
      Per distinct workflow: columnId → resolved trait flags; null when the IR failed to resolve or
      has no v2 columns, which leaves every lookup undefined and defers to the helper's documented
      degraded mode.

      Was a hand-rolled copy of `isWipColumnRole`: it stored only `countsTowardWip` as a boolean and
      re-implemented flags-first-then-legacy-id inline. Storing the flags object instead lets the
      shared predicate decide, so this scheduler and the role helpers cannot drift on what "counts as
      WIP" means. Behaviour is identical in all four states — column present with the flag true or
      false (flags win), column absent from a resolved IR, and IR resolution failed (both fall back
      to the legacy id).
      */
      const columnFlagsByWorkflowId = new Map<string, Map<string, ColumnRoleTraitFlags> | null>();
      for (const workflowId of new Set(workflowIdByTaskId.values())) {
        try {
          const ir = await resolveWorkflowIrById(this.store, workflowId, wipIrCache);
          const columns = (ir as WorkflowIrV2).columns;
          columnFlagsByWorkflowId.set(
            workflowId,
            columns ? new Map(columns.map((c) => [c.id, resolveColumnFlags(c)])) : null,
          );
        } catch {
          columnFlagsByWorkflowId.set(workflowId, null);
        }
      }
      const columnFlagsForTask = (task: Task): ColumnRoleTraitFlags | undefined =>
        columnFlagsByWorkflowId.get(workflowIdByTaskId.get(task.id) ?? "builtin:coding")?.get(task.column);
      const isWipColumnTask = (task: Task): boolean =>
        isWipColumnRole(columnFlagsForTask(task), task.column);
      /*
      FNXC:WorkflowLifecycleColumns 2026-07-30-19:05:
      The review-lane twin of `isWipColumnTask`, over the SAME resolved flags map.

      The file-scope lease sweep below had a renamed-board hole in the shape 2026-07-30-16:30 already
      fixed for the wip half: the review pass gated on the literal `column === "in-review"`, so on a
      renamed board no review card entered `activeScopes` and its worktree's files read as free while
      the merge was still in flight. Fixing only the wip half left the two halves of one registry
      disagreeing. Same predicate, same flags, so they cannot drift.
      */
      const isReviewColumnTask = (task: Task): boolean =>
        isReviewColumnRole(columnFlagsForTask(task), task.column);
      const isTerminalColumnTask = (task: Task): boolean =>
        isTerminalColumnRole(columnFlagsForTask(task), task.column);
      /*
      FNXC:ConcurrencyAdmission 2026-12-05-04:20 (RUFU-879):
      Carried-handoff revalidation rides the SAME resolved flags as the two lane predicates above, so a
      renamed board cannot make a card that already reached its WIP lane look still honourable — the hole
      the 2026-07-30 conversions closed for the file-scope registry, in the same shape. It sits here
      rather than at the head of the sweep for that reason: the flags map is built a few lines above.
      */
      this.executeHandoffs.revalidate(
        (taskId) => tasks.find((task) => task.id === taskId),
        (task) => ({
          alreadyDispatched: isWipColumnTask(task),
          heldInTerminalLane: isReviewColumnTask(task) || isTerminalColumnTask(task),
        }),
      );
      /*
      FNXC:ConcurrencyIndicators 2026-08-01-19:22:
      Failed WIP is not a live holder (isRunningAgentTask). Keep the WIP list aligned so
      same-sweep executor reservation arithmetic does not re-count stranded failed parks.
      */
      const wipTaskIds = tasks
        .filter((task) => isWipColumnTask(task) && task.status !== "failed")
        .map((task) => task.id);
      /*
      FNXC:CapacityModel 2026-09-01-14:49:
      Worktree capacity counts canonically live tasks that are in WIP or retain an unmerged singular
      or workspace checkout. Checkout-free planning is excluded, while WIP counts before acquisition
      to close the dispatch-to-persistence window and a live replan card retains its real disk slot.
      Same-sweep reservations below keep newly released execution candidates visible immediately.
      */
      /*
      FNXC:WorkflowScheduling 2026-08-09-11:01:
      The active-worktree count resolves every task's IR before the hold sweep. It
      must read the same pass-scoped selection cache rather than silently adding
      one selection query per card after the batch; otherwise this production
      path recreates issue #3364's three-connection-pool saturation.

      FNXC:ReadAttribution 2026-12-17-17:32 (RUFU-889):
      The cache handoffs are NAMED, non-`async` functions, not an async arrow inside the trap. A hit
      returns an already-settled promise (no slot, no read); a miss forwards the receiver call directly
      on the caller's synchronous turn, so a sampled attribution stack still names the function that
      asked instead of terminating at an anonymous closure. The `this` binding (the live store) and the
      batch prefill above are unchanged.
      */
      const liveStore = this.store;
      function serveSelectionRead(
        taskId: string,
      ): Promise<{ workflowId: string; stepIds: string[] } | undefined> {
        if (selectionCache.has(taskId)) return Promise.resolve(selectionCache.get(taskId));
        /*
        FNXC:CapacityPassSelectionReadShape 2026-12-17-17:40 (RUFU-889 Step 4):
        A miss that reaches the live reader is recorded on fulfillment — including the
        absent-selection answer, which is the N+1 shape the batch prefill deliberately never seeds
        (RUFU-312: a batch may not infer absence for an id it did not read). A throwing read settles
        its rejection and records nothing, so a failed read stays retryable exactly as before. The
        fill is pass-scoped: this cache lives and dies with the pass, so a write committed after the
        pass opened is never shadowed by it, and the shipped 500 ms memo keeps its own bound.
        */
        return liveStore.getTaskWorkflowSelectionAsync(taskId).then((selection) => {
          selectionCache.set(taskId, selection);
          return selection;
        });
      }
      function serveSelectionReadSync(taskId: string): { workflowId: string; stepIds: string[] } | undefined {
        if (selectionCache.has(taskId)) return selectionCache.get(taskId);
        /*
        FNXC:CapacityPassSelectionReadShape 2026-12-17-19:06 (RUFU-889 code review P2):
        The sync leg mirrors the async leg's miss-fill: a fulfilled sync read (including an
        absent-selection answer) is recorded into the pass cache, so "one read per id per pass" holds
        on BOTH legs for stores that expose only the sync reader (mock/test-mode shapes). A throwing
        read propagates before the fill and records nothing, staying retryable.
        */
        const selection = liveStore.getTaskWorkflowSelection(taskId);
        selectionCache.set(taskId, selection);
        return selection;
      }
      const selectionCachedStore = new Proxy(this.store, {
        get: (target, property, receiver) => {
          if (property === "getTaskWorkflowSelectionAsync") {
            return serveSelectionRead;
          }
          if (property === "getTaskWorkflowSelection") {
            return serveSelectionReadSync;
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      /*
      FNXC:ExternalBlock 2026-10-19-20:28 (RUFU-374):
      ONE proof object for the whole pass. Every capacity derivation below — the worktree reservation,
      the agent holder set, and the serialized final-claim snapshot — receives this same object, so
      the two dimensions answer the checkout question from one prover and one verdict per
      (path, baseRef). Constructing it per call site was already a latent disagreement: two literals
      could drift in `settings` or `rootDir` while both claimed to describe the same pass.
      */
      const capacityEmptinessProof: CapacityEmptinessProof = {
        rootDir: () => this.store.getRootDir(),
        settings,
      };
      /* RUFU-200: pass the emptiness proof so a retained checkout that is clean AND zero commits
         ahead of base releases its `maxWorktrees` slot instead of phantom-holding capacity; the
         shared prover cache makes this the same git evidence the dormant-lease pass reads below. */
      const activeWorktreeTaskIds = await persistedWorktreeHolderTaskIdsFromStore(
        selectionCachedStore,
        tasks,
        capacityEmptinessProof,
        // RUFU-698: same workflow-IR/selection caches as the claim snapshot below, per pass.
        { irCache: wipIrCache, selectionCache },
      );
      let reservedWorktreeSlots = activeWorktreeTaskIds.length;
      let reservedConcurrentSlots = wipTaskIds.length;
      const dispatchPrepByTaskId = new Map<string, {
        baseBranch: string | null;
        dispatchStormCount: number;
        dispatchTimestamp: string;
        effectiveNodeId: string | null;
        effectiveNodeSource: string;
        observedOverlapBlockedBy: string | null;
        task: Task;
      }>();
      /* RUFU-698: versioned so the lease scan can reuse one sorted view per pass (see `scopeScanView`). */
      const activeScopes = new VersionedScopeMap<string, string[]>();
      const activeScopeColumns = new Map<string, Task["column"]>();
      const dormantScopes = new VersionedScopeMap<string, QueuedOverlapCandidate>();
      const dormantScopeColumns = new Map<string, Task["column"]>();
      const leaseWaiverIds = new VersionedScopeMap<string, readonly string[]>();
      const overlapIgnorePaths = settings.overlapIgnorePaths ?? [];
      const filteredScopeByTaskId = new Map<string, string[]>();
      const getFilteredFileScope = async (task: Pick<Task, "id" | "workspaceWorktrees">): Promise<string[]> => {
        const cached = filteredScopeByTaskId.get(task.id);
        if (cached !== undefined) return cached;
        const scope = await this.store.parseFileScopeFromPrompt(task.id);
        const filteredScope = normalizeOverlapScopeForTask(
          task,
          filterPathsByIgnoreList(scope, overlapIgnorePaths, { ignoreHiddenOverlapPaths: settings.ignoreHiddenOverlapPaths }),
        );
        filteredScopeByTaskId.set(task.id, filteredScope);
        return filteredScope;
      };

      /*
      FNXC:CapacitySlotCost 2026-10-16-20:50 (RUFU-698 Step 2):
      The final-claim snapshot is the last thing a reservation does before it asks the admission
      coordinator for a slot, and it is derived from facts that cannot change within a sweep pass: the
      same whole board, the same capacity predicates. It used to be built INSIDE the `reserveSlot`
      closure, so `??=` memoized one candidate instead of one pass and every candidate paid a whole-board
      `listTasks` plus both capacity fan-outs. A full pool is the worst case — every candidate takes the
      refusal path — which is how one field sweep logged `slot=13770ms`, `released=0`, and a starved tail
      of 444 cards on a 642-task project.

      Hoisting the memo to pass scope makes it one derivation per pass. Two invariants have to survive
      that sharing, and both are held here rather than hoped for:
       - **same-pass admissions stay visible.** The snapshot is a baseline; the ids this pass admitted are
         unioned in by `claimsIncludingThisPass` so a later candidate never competes against a count that
         forgot an earlier release, and `ProjectAdmissionCoordinator` dedupes a reservation against
         `claimedTaskIds` by task id, so the union cannot double-count the same card.
       - **freshness stays pass-bound.** Selection/IR caches are per-pass (RUFU-073: a selection write
         invalidates lane state and the next pass must observe it), so this is reuse inside one pass, not a
         memo that outlives it. Cross-lane safety is unchanged: the coordinator still serialises merge,
         planning and execution admission in-process, and the host semaphore still gates other processes.
      */
      type PassClaimSnapshot = {
        agent: { count: number; ids: string[] };
        worktree: { count: number; ids: string[] };
      };
      const capacityCaches = { irCache: wipIrCache, selectionCache };
      let passClaimSnapshot: Promise<PassClaimSnapshot> | undefined;
      const getPassClaimSnapshot = (): Promise<PassClaimSnapshot> => (passClaimSnapshot ??= (async () => {
        /*
        FNXC:BoardReadExcludeLog 2026-10-12-21:19 (RUFU-615 tranche 6): a V8 sampling heap profile of the live dashboard
        attributed 1,187 MiB of one 10-minute window to `listTasksImpl -> rowToTask -> fromJson` - the whole-project
        list hydrated per pass, where `project.tasks.log` averages 56 KB per card (146 MiB stored). This consumer
        keys on ids/claim ids only and has zero `task.log` reads, so `excludeLog` removes the decode without
        changing which rows or fields it can observe; the shared loader already falls back to `timing_total_ms` +
        `log_recent` for the log-derived signals.
        */
        /*
        FNXC:CapacityModel 2026-09-01-14:49:
        Full rows are re-read and each dimension is derived from its own canonical predicate, so the two
        dimensions never disagree by sharing a slimmed projection. RUFU-698 moved that re-read from inside
        each candidate's serialized drain to once per pass: the drain still serialises the three lanes
        through `projectAdmissionCoordinator`, and the pass's own admissions are unioned back in below,
        so nothing claims the final slot twice.
        */
        const liveTasks = await this.store.listTasks({ slim: false, includeArchived: false, excludeLog: true });
        /*
        Both dimensions enrich the SAME rows through `selectionCachedStore` and one shared cache pair, so
        the pass resolves a workflow IR once per workflow instead of once per dimension per candidate.
        */
        const [agentIds, worktreeIds] = await Promise.all([
          /* RUFU-374: the agent dimension now takes the same proof, so a card frozen by an external
             block with no checkout behind it stops charging this pass a `maxConcurrent` slot. */
          persistedTopLevelAgentTaskIdsFromStore(selectionCachedStore, liveTasks, capacityCaches, capacityEmptinessProof),
          /* RUFU-200: same proof as the reservation above, so the serialized final-claim
             snapshot and the capacity readout never disagree with admission. */
          persistedWorktreeHolderTaskIdsFromStore(
            selectionCachedStore,
            liveTasks,
            capacityEmptinessProof,
            capacityCaches,
          ),
        ]);
        return {
          agent: { count: agentIds.length, ids: agentIds },
          worktree: { count: worktreeIds.length, ids: worktreeIds },
        };
      })());
      /** The pass baseline plus every card this pass admitted and still holds — never a stale under-count. */
      const claimsIncludingThisPass = async (): Promise<PassClaimSnapshot> => {
        const claim = await getPassClaimSnapshot();
        const admittedThisPass = [...dispatchPrepByTaskId.keys()];
        if (admittedThisPass.length === 0) return claim;
        /* Union by id: an admission whose durable row the baseline already saw must not count twice. */
        const agentIds = new Set([...claim.agent.ids, ...admittedThisPass]);
        const worktreeIds = new Set([...claim.worktree.ids, ...admittedThisPass]);
        return {
          agent: { count: agentIds.size, ids: [...agentIds] },
          worktree: { count: worktreeIds.size, ids: [...worktreeIds] },
        };
      };

      const mergeShadowEnabled = settings.mergeRequestContractShadowEnabled === true;
      const markerAcceptedByTaskId = new Map<string, boolean>();
      if (mergeShadowEnabled) {
        const dependencyIds = new Set(tasks.flatMap((candidate) => candidate.dependencies));
        for (const depId of dependencyIds) {
          markerAcceptedByTaskId.set(depId, (await this.store.getCompletionHandoffAcceptedMarker(depId)) !== null);
        }
      }
      /*
      FNXC:WorkflowLifecycleColumns 2026-07-30-19:05:
      Resolved ONCE per sweep, over the dependency cards actually referenced — not per dependent,
      and not over the whole board. `tasks` is already in memory, so this adds workflow-IR reads
      bounded by the number of distinct workflows, not by the number of dependency edges.
      */
      const referencedDependencyIds = new Set(tasks.flatMap((candidate) => candidate.dependencies));
      const satisfactionColumnsByTaskId = await resolveDependencySatisfactionColumns(
        this.store,
        tasks.filter((candidate) => referencedDependencyIds.has(candidate.id)),
        new Map<string, WorkflowIr>(),
      );
      const schedulingDependencyOptions = mergeShadowEnabled
        ? {
          satisfactionColumnsByTaskId,
          markerAcceptedByTaskId,
          onParityDiff: (diff: SchedulingDependencyParityDiff) => {
            this.emitDependencyParityDiff(diff);
          },
        }
        : { satisfactionColumnsByTaskId };

      // Handoff reads are asynchronous, so resolve them before classifying review holders.
      const reviewHandoffMarkerMap = new Map<string, boolean>();
      if (mergeShadowEnabled) {
        for (const task of tasks) {
          if (isReviewColumnTask(task)) {
            reviewHandoffMarkerMap.set(task.id, (await this.store.getCompletionHandoffAcceptedMarker(task.id)) !== null);
          }
        }
      }

      /*
      FNXC:OverlapScheduling 2026-09-08-21:05 (RUFU-200):
      Prove emptiness ONCE per pass, for exactly the cards that would otherwise be registered as dormant
      holders. A per-candidate proof would fan out `tasks x candidates` git calls on a scheduling hot
      path; the shared prover bounds that to one `concurrency`-wide wave with a short TTL. Restricting to
      the would-be-dormant set is also what keeps a live WIP or review holder from being re-proven under
      a verdict its lane never consumes.
      */
      const dormantProofCandidates = settings.groupOverlappingFiles
        ? tasks.filter((task) =>
            !task.deletedAt
            && !isWipColumnTask(task)
            && !isReviewColumnTask(task)
            && !isTerminalColumnTask(task)
            && taskHoldsUnmergedCheckout(task))
        : [];
      const cadenceRootDir = this.store.getRootDir();
      const cadenceBefore = readCheckoutEmptinessCadenceCounters(cadenceRootDir);
      const checkoutEmptinessByTaskId = await proveDormantCheckoutEmptiness({
        rootDir: () => this.store.getRootDir(),
        settings,
        candidates: dormantProofCandidates,
        // RUFU-425: admission reads these verdicts, so a leg that is not its own repository is named
        // on the holder's card instead of only lowering the pass's confidence.
        store: this.store,
        /*
        FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
        Admission classification is a `dispatch` ask: the short 10 s bound, never the dormant long
        window. Class-locked with the gridlock detector so both cannot disagree on one holder.
        */
        freshnessClass: "dispatch",
      });
      /*
      FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
      One bounded cadence row per candidate-bearing admission pass. The prover owns the counters;
      this lane only snapshots around the fan-out and emits where a store exists (the prover holds
      no store and cannot emit itself). No candidates, no row. The shared-core cooldown window bounds
      a sustained candidate set to one row per window per (source, class). Sink health is the
      FN-9175 bounded seam: an absent, throwing, rejecting, or hanging sink leaves proof, reuse, and
      every classification decision identical.
      */
      if (dormantProofCandidates.length > 0) {
        const cadenceAfter = readCheckoutEmptinessCadenceCounters(cadenceRootDir);
        const cadenceNow = Date.now();
        if (claimEmptinessCadenceWindow("scheduler:dispatch", cadenceNow)) {
          void emitBoundedRunAudit(this.store, {
            agentId: "scheduler",
            runId: `checkout-emptiness-cadence:scheduler:dispatch:${Math.floor(cadenceNow / WEDGE_RENOTIFY_COOLDOWN_MS)}`,
            domain: "git",
            mutationType: "worktree:emptiness-proof-cadence",
            target: EMPTINESS_CADENCE_AUDIT_TARGET,
            metadata: {
              candidates: dormantProofCandidates.length,
              reusedCount: Math.max(0, cadenceAfter.reusedCount - cadenceBefore.reusedCount),
              provenCount: Math.max(0, cadenceAfter.provenCount - cadenceBefore.provenCount),
              backoffStage: cadenceAfter.maxBackoffStage,
              reprovenReason: dominantEmptinessReprovenReason(cadenceBefore, cadenceAfter),
              freshnessClass: "dispatch",
            },
          }, { log: schedulerLog });
        }
      }

      if (settings.groupOverlappingFiles) {
        for (let task of tasks) {
          // Receipt holders parse before classification so a changed declared scope fails closed.
          const receiptScope = task.fileScopeLeaseRelease ? await getFilteredFileScope(task) : undefined;
          task = await invalidateMismatchedFileScopeLeaseRelease(
            this.store,
            task,
            receiptScope ? fileScopeLeaseScopeFingerprint(receiptScope) : undefined,
          );
          const classification = classifyFileScopeLease(task, tasks, {
            mergeRequestContractShadowEnabled: mergeShadowEnabled,
            handoffAccepted: reviewHandoffMarkerMap.get(task.id) ?? false,
            schedulingDependencyOptions,
            /* FNXC:OverlapScheduling 2026-09-08-21:05 (RUFU-200): the pass-level proof for THIS holder;
               undefined when the prover did not run (feature off) or could not key it — both fail closed. */
            checkoutEmptiness: checkoutEmptinessByTaskId.get(task.id),
            isWipColumn: isWipColumnTask(task),
            isReviewColumn: isReviewColumnTask(task),
            isTerminalColumn: isTerminalColumnTask(task),
            scopeFingerprint: receiptScope ? fileScopeLeaseScopeFingerprint(receiptScope) : undefined,
          });
          // Classification intentionally precedes prompt parsing for non-receipt holders: idle backlog cards do not own a lease.
          if (classification.kind === "none") continue;
          const filteredScope = receiptScope ?? await getFilteredFileScope(task);
          if (isCoordinationOnlyTask(task, filteredScope) || filteredScope.length === 0) continue;

          leaseWaiverIds.set(task.id, classification.waivedForTaskIds);
          if (classification.kind === "active") {
            activeScopes.set(task.id, filteredScope);
            activeScopeColumns.set(task.id, task.column);
          } else {
            dormantScopes.set(task.id, {
              id: task.id,
              createdAt: task.createdAt,
              column: task.column,
              ...(task.columnMovedAt ? { columnMovedAt: task.columnMovedAt } : {}),
              ...(task.queueBoost ? { queueBoost: task.queueBoost } : {}),
              scope: filteredScope,
            });
            dormantScopeColumns.set(task.id, task.column);
          }
        }
      }

      /*
      FNXC:CapacitySlotCost 2026-10-16-20:50 (RUFU-698 Step 2):
      The lease scan used to rebuild and locale-sort the whole active-scope registry for EVERY candidate
      (`Array.from(activeScopes.entries()).sort(...)`) and copy the dormant registry alongside it, so the
      pass paid an O(n log n) rebuild per candidate for a view that only changes when this very pass
      admits or releases a card. The registries are versioned, so the derived view is rebuilt on the first
      scan after a real mutation and reused otherwise. The holder-selection rules — deterministic id order,
      waiver skip, active before dormant — are untouched.
      */
      let scopeScanViewCache: { version: number; active: [string, string[]][]; dormant: QueuedOverlapCandidate[] } | undefined;
      const scopeScanView = (): { active: [string, string[]][]; dormant: QueuedOverlapCandidate[] } => {
        // Each version only ever increases, so the sum changes exactly when any registry mutated.
        const version = activeScopes.version + dormantScopes.version + leaseWaiverIds.version;
        if (scopeScanViewCache?.version !== version) {
          scopeScanViewCache = {
            version,
            active: [...activeScopes.entries()].sort(([aId], [bId]) => aId.localeCompare(bId)),
            dormant: [...dormantScopes.values()],
          };
        }
        return scopeScanViewCache;
      };

      const findOverlappingFileScopeLease = (
        candidate: Task,
        candidateScope: string[],
      ): { id: string; kind: "active" | "dormant"; column: Task["column"] } | null => {
        const scanView = scopeScanView();
        const activeHolderId = scanView.active
          .find(([holderId, holderScope]) =>
            holderId !== candidate.id
            && leaseWaiverIds.get(holderId)?.includes(candidate.id) !== true
            && this.pathsOverlap(candidateScope, holderScope),
          )?.[0];
        if (activeHolderId) {
          return {
            id: activeHolderId,
            kind: "active",
            column: activeScopeColumns.get(activeHolderId) ?? "in-progress",
          };
        }

        const dormantHolder = findHigherPriorityQueuedOverlap(
          {
            id: candidate.id,
            createdAt: candidate.createdAt,
            column: candidate.column,
            ...(candidate.columnMovedAt ? { columnMovedAt: candidate.columnMovedAt } : {}),
            ...(candidate.queueBoost ? { queueBoost: candidate.queueBoost } : {}),
            scope: candidateScope,
          },
          scopeScanView().dormant.filter(
            (holder) => holder.id !== candidate.id && leaseWaiverIds.get(holder.id)?.includes(candidate.id) !== true,
          ),
          this.pathsOverlap,
        );
        if (!dormantHolder) return null;
        return {
          id: dormantHolder.id,
          kind: "dormant",
          column: dormantScopeColumns.get(dormantHolder.id) ?? "todo",
        };
      };

      const freshOverlapBlockerStillBlocks = async (
        candidate: Task,
        blockerId: string,
      ): Promise<boolean> => {
        const freshSettings = await this.store.getSettings();
        if (freshSettings.groupOverlappingFiles !== true) return false;
        const blocker = await this.store.getTask(blockerId).catch(() => null);
        if (!blocker) return false;
        const liveTasks = tasks.map((entry) => {
          if (entry.id === candidate.id) return candidate;
          if (entry.id === blocker.id) return blocker;
          return entry;
        });
        if (!liveTasks.some((entry) => entry.id === blocker.id)) liveTasks.push(blocker);
        if (!liveTasks.some((entry) => entry.id === candidate.id)) liveTasks.push(candidate);
        const classification = classifyFileScopeLease(blocker, liveTasks, {
          mergeRequestContractShadowEnabled: freshSettings.mergeRequestContractShadowEnabled === true,
          handoffAccepted: freshSettings.mergeRequestContractShadowEnabled === true && isReviewColumnTask(blocker)
            ? (await this.store.getCompletionHandoffAcceptedMarker(blocker.id)) !== null
            : false,
          schedulingDependencyOptions,
          /*
          FNXC:OverlapScheduling 2026-09-08-21:05 (RUFU-200):
          Re-use the pass-level proof so this revalidation can never disagree with the admission decision
          that produced the wedge it is clearing: two different answers for one holder would make the
          card oscillate between "blocked" and "free". A blocker the pass did not prove (it was not a
          would-be-dormant holder then) has no entry, which is the fail-closed holder answer.
          */
          checkoutEmptiness: checkoutEmptinessByTaskId.get(blocker.id),
          isWipColumn: isWipColumnTask(blocker),
          isReviewColumn: isReviewColumnTask(blocker),
          isTerminalColumn: isTerminalColumnTask(blocker),
        });
        if (!fileScopeLeaseBlocksCandidate(blocker, candidate, classification)) return false;
        const freshIgnorePaths = freshSettings.overlapIgnorePaths ?? [];
        const candidateScope = normalizeOverlapScopeForTask(candidate, filterPathsByIgnoreList(
          await this.store.parseFileScopeFromPrompt(candidate.id),
          freshIgnorePaths,
          { ignoreHiddenOverlapPaths: freshSettings.ignoreHiddenOverlapPaths },
        ));
        if (candidateScope.length === 0 || isCoordinationOnlyTask(candidate, candidateScope)) return false;
        const blockerScope = normalizeOverlapScopeForTask(blocker, filterPathsByIgnoreList(
          await this.store.parseFileScopeFromPrompt(blocker.id),
          freshIgnorePaths,
          { ignoreHiddenOverlapPaths: freshSettings.ignoreHiddenOverlapPaths },
        ));
        if (blockerScope.length === 0 || isCoordinationOnlyTask(blocker, blockerScope)) return false;
        return this.pathsOverlap(candidateScope, blockerScope);
      };
      const clearObservedOverlapIfStillStale = async (
        candidate: Task,
        observedBlockerId: string | null | undefined,
      ): Promise<boolean> => {
        if (typeof observedBlockerId !== "string" || observedBlockerId.trim().length === 0) return false;
        if (await freshOverlapBlockerStillBlocks(candidate, observedBlockerId)) return false;
        let cleared = false;
        const clearIfUnchanged = (live: Task): TaskUpdatePatch | null => {
          if (live.deletedAt != null || (live.overlapBlockedBy ?? null) !== observedBlockerId) return null;
          cleared = true;
          return { overlapBlockedBy: null };
        };
        if (typeof this.store.updateTaskAtomic === "function") {
          await this.store.updateTaskAtomic(candidate.id, clearIfUnchanged);
          return cleared;
        }
        // Compatibility only for structural test/extension stores; production TaskStore is atomic.
        const live = await this.store.getTask(candidate.id).catch(() => null);
        if (!live) return false;
        const patch = clearIfUnchanged(live);
        if (patch) await this.store.updateTask(candidate.id, patch);
        return cleared;
      };

      const result = await runHoldReleaseSweep(this.store, {
        // FNXC:CapacitySlotCost 2026-10-29-12:02 (RUFU-698 Step 2): real clock in production; see `SchedulerOptions.holdReleaseClock`.
        now: this.options.holdReleaseClock ?? (() => Date.now()),
        /*
        FNXC:HoldReleaseSingleBoardRead 2026-11-30-16:45 (RUFU-1207 Step 4 / AC4):
        Hand the sweep the board this tick already read, in the shape it reads. This is the collapse:
        before it, one tick read all ~2 600 rows twice - once here in the tick's shape and once inside
        `runHoldReleaseSweep` in `SWEEP_READ_FIELDS` - and the second read was the measured 8.8-18.9 s
        `prefetch` that spent the sweep's whole budget before its first card. The shapes agree because
        `schedulerBoardRead()` selects `SWEEP_READ_FIELDS`; the rows are the same object, so the pass's
        candidate pool, its capacity occupancy counts and its dependency snapshot cannot disagree with
        each other the way two separate reads could. `hold-release-sweep-supplied-board.pg.test.ts`
        proves the release vector is byte-identical to the self-read path on a real store, and the sweep
        issues zero `listTasks` calls on this path (`boardReadCount: 0` on its own audit row).
        */
        tasks,
        selectionCache,
        /*
        FNXC:WorkflowIrHoist 2026-11-08-05:57 (RUFU-871):
        Hand the sweep the IR cache this pass ALREADY filled. `columnFlagsByWorkflowId` above resolved
        every distinct workflow on the board into `wipIrCache` through the same `resolveWorkflowIrById`
        key, and `reserveSlot` below resolves through it again — so without this the sweep re-read every
        `workflow_definitions` row the pass had just read, into a Map that dies with the pass. Same
        scope, same key, same pass lifetime as the `selectionCache` sharing that already happens on the
        line above.
        */
        irCache: wipIrCache,
        reserveSlot: async (task, _target, pass?: HoldReleasePass): Promise<SlotReservation | null> => {
          /*
          FNXC:HoldReleaseSlotAttribution 2026-10-16-17:19 (RUFU-698 Step 1):
          Records FULL wall time into the pass's `slot:*` child buckets so the reservation leg names where
          its time goes instead of being inferred from `slot` ÷ an unknown call count. Outside a sweep
          there is no pass and no observer — the call runs unwrapped, with no behavior change.
          */
          const obs = <T>(name: string, fn: () => T | Promise<T>): Promise<T> => (pass ? pass.wall(name, fn) : Promise.resolve(fn()));
          /*
          FNXC:HoldReleaseSlotResidual 2026-11-18-00:26 (RUFU-719 Step 2):
          The EXCLUSIVE recorder for a parent segment that itself wraps a nested `slot:*` child or a nested
          sweep bucket. `obs` (full) is for a true leaf — no nested attribution — whose whole window IS its
          own cost. `obsNet` is for the three segments that contain attribution of their own and so must
          report only their exclusive time, or the printed child sum double-counts and the residual
          reappears:
          - `slot:dispatch-guard` wraps `validateDispatchableExecution`, whose `isUnplannedForExecution`
            records the `unplanned` sweep bucket `net("slot")` already subtracted from `slot`;
          - `slot:admission` wraps `claimSharedPoolOccupants`, whose `slot:claim-snapshot` child is timed
            inside the admission window;
          - `slot:refusal-diagnostic` wraps `computeCapacityGateFacts`, the `capacity` sweep bucket.
          A parent recorded FULL would contain time `slot` already netted out, so its child would exceed the
          parent's own contribution and `sum(slotChildren) + slot:residual` would overshoot `slot`.
          Outside a sweep there is no pass and no observer — the call runs unwrapped, no behavior change.
          */
          const obsNet = <T>(name: string, fn: () => Promise<T>): Promise<T> => (pass ? pass.wallNet(name, fn) : Promise.resolve(fn()));
          /*
          FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593):
          The candidate boundary is the scheduler's cancellation checkpoint, and it sits HERE on purpose —
          before this candidate reads, reserves, or writes anything — because it is the one boundary in the
          dispatch path where stopping costs nothing. Everything after a successful `admitNext` handoff, after
          `acquireSymbolLocks`, and after `registerPreHeldExecutorSlot` must run to its own unwind (drop the
          slot, release the scope, return the lock), so a checkpoint placed inside one of those regions would
          leak capacity the successor then inherits. Those regions are fenced at their seams below instead of
          interrupted here.

          Marking progress per candidate is also what keeps a big board honest: a sweep slowly working 300
          candidates is advancing, and an advancing pass is never force-opened.
          */
          authority.markProgress("hold-release-sweep");
          if (authority.fence.isRevoked()) {
            this.holdReleaseAbandonLog.logOnce(
              schedulerLog,
              "hold-release-sweep",
              "revoked",
              "hold/release sweep abandoned: this schedule pass no longer holds write authority",
              "warn",
            );
            return null;
          }
          let reservedScope = false;
          let priorActiveScope: string[] | undefined;
          let priorActiveScopeColumn: Task["column"] | undefined;
          let priorDormantScope: QueuedOverlapCandidate | undefined;
          let priorDormantScopeColumn: Task["column"] | undefined;
          let priorLeaseWaiverIds: readonly string[] | undefined;
          const releaseReservedScope = (): void => {
            if (!reservedScope) return;
            if (priorActiveScope) {
              activeScopes.set(task.id, priorActiveScope);
              activeScopeColumns.set(task.id, priorActiveScopeColumn ?? task.column);
            } else {
              activeScopes.delete(task.id);
              activeScopeColumns.delete(task.id);
            }
            if (priorDormantScope) {
              dormantScopes.set(task.id, priorDormantScope);
              dormantScopeColumns.set(task.id, priorDormantScopeColumn ?? task.column);
            } else {
              dormantScopes.delete(task.id);
              dormantScopeColumns.delete(task.id);
            }
            if (priorLeaseWaiverIds !== undefined) {
              leaseWaiverIds.set(task.id, priorLeaseWaiverIds);
            } else {
              leaseWaiverIds.delete(task.id);
            }
            reservedScope = false;
          };

          /*
          FNXC:WorkflowScheduling 2026-07-07-00:00:
          The workflow-column dispatch path is the only dispatcher when the flag is on, so the planning/bootstrap guards from the legacy todo filter must also apply here — and they must be TRAIT-based, not keyed on the literal "todo" column id. A custom workflow's intake/planning column can be renamed (`ideas`, `Inbox`, the default workflow's renamed "Planning"), so gating this guard on `task.column === "todo"` alone let an unplanned card in a renamed intake column bypass the stub check and release straight into execution (FN-7648). `isUnplannedForExecution` resolves the intake trait on the task's OWN resolved workflow IR so every renamed variant is covered.
          */
          try {
            /*
            FNXC:HoldReleaseSlotResidual 2026-11-18-00:26 (RUFU-719 Step 2):
            The whole IR-resolve + unplanned-check guard is now ONE named child, `slot:dispatch-guard`, on
            the EXCLUSIVE recorder. `isUnplannedForExecution` reads PROMPT.md through the pass memo, so on
            the cold-memo path it records the `prompt` sweep bucket INSIDE this window — the exact nested
            sweep bucket `net("slot")` already subtracted from the printed `slot`. A FULL recorder here
            would contain that `prompt` time and the child sum would overshoot `slot`; `obsNet` reports the
            guard's own time only. The refusal marker runs after the child (a rare write, left to the
            residual), matching the pre-RUFU-719 ordering.
            */
            let guardUnplanned = false;
            let guardIr: Awaited<ReturnType<typeof resolveWorkflowIrForTask>> | undefined;
            await obsNet("slot:dispatch-guard", async () => {
              guardIr = await resolveWorkflowIrForTask(this.store, task.id, wipIrCache, selectionCache);
              // RUFU-209: this guard re-checks the SAME snapshot task the sweep just checked for readiness,
              // so forward the sweep's pass and its PROMPT.md memo. A reservation invoked outside a sweep
              // (pass undefined) keeps its own live read.
              guardUnplanned = await isUnplannedForExecution(this.store, task, guardIr, pass);
            });
            if (guardUnplanned) {
              // RUFU-209: the guard above just resolved this task's PROMPT.md (via the pass memo or a
              // live read); the refusal marker re-reads the SAME fact, so forward the pass and the
              // recorder's read becomes a memo hit instead of a second PROMPT.md round trip.
              await checkAndRecordUnplannedExecutionBlock(this.store, task, guardIr!, pass);
              return refuseReservation(pass, task.id, { gate: "unplanned-for-execution" });
            }
          } catch {
            // IR resolution failure: fall through to the filesystem/other guards below,
            // which handle a missing/invalid workflow via their own error paths.
          }

          const unmetDeps = getUnmetSchedulingDependencies(task, tasks, schedulingDependencyOptions);
          if (unmetDeps.length > 0) {
            const normalizedUnmetDeps = [...new Set(unmetDeps)].sort();
            /*
            FNXC:WorkflowScheduling 2026-08-05-06:22:
            Dependency blocking and file-scope blocking are independent display truths. Keep the unfinished dependency authoritative while re-deriving overlapBlockedBy from the same active-scope registry used for dispatch, so paused/re-scoped leases disappear and resumed or replacement leases reappear without waiting for the dependency to finish.
            */
            let activeOverlapBlockedBy: string | null = null;
            try {
              const taskScope = await obs("slot:scope", () => getFilteredFileScope(task));
              if (taskScope.length > 0 && !isCoordinationOnlyTask(task, taskScope)) {
                activeOverlapBlockedBy = findOverlappingFileScopeLease(task, taskScope)?.id ?? null;
              }
            } catch (error) {
              schedulerLog.warn(`Failed to refresh file-scope overlap blocker for dependency-blocked task ${task.id}`, error);
            }
            await this.transitionQueuedEpisode(task, {
              signature: `dependency:${normalizedUnmetDeps.join(",")}`,
              blockedBy: unmetDeps[0] ?? null,
              overlapBlockedBy: activeOverlapBlockedBy,
              action: `queued — unmet dependencies: ${unmetDeps.join(", ")}`,
            });
            this.options.onBlocked?.(task, unmetDeps);
            return refuseReservation(pass, task.id, { gate: "unmet-dependencies" });
          }

          if (this.options.missionStore && task.sliceId) {
            try {
              /*
              FNXC:HoldReleaseSlotResidual 2026-11-18-00:26 (RUFU-719 Step 2):
              The three mission/slice/milestone reads that decide whether a card's mission is blocked run
              for every slice-linked candidate and were un-attributed. Named `slot:mission-gate`; the queued
              write on the blocked branch is a rare refusal and stays in the residual.
              */
              const missionBlocked = await obs("slot:mission-gate", async () => {
                const slice = await this.options.missionStore!.getSlice(task.sliceId!);
                const milestone = slice ? await this.options.missionStore!.getMilestone(slice.milestoneId) : undefined;
                const mission = milestone ? await this.options.missionStore!.getMission(milestone.missionId) : undefined;
                return mission?.status === "blocked";
              });
              if (missionBlocked) {
                await authority.fence.performWrite("lifecycle", () => this.store.updateTask(task.id, { status: "queued" }));
                await this.logDispatchQueuedReason(task.id, "queued — mission is blocked");
                return refuseReservation(pass, task.id, { gate: "mission-blocked" });
              }
            } catch (err: unknown) {
              const errorMessage = err instanceof Error ? err.message : String(err);
              schedulerLog.warn(
                `Mission/slice lookup failed during workflow scheduling (task ${task.id}): ${errorMessage} — proceeding without blocked-slice check`,
              );
            }
          }

          /*
          FNXC:WorkflowScheduling 2026-06-23-11:12:
          The workflow sweep is the only dispatcher, so the scheduler-only pre-dispatch gates must run before a capacity hold moves to an execution column. Keep dependency, filesystem, node-routing, permanent-agent, and oscillation checks on this path instead of relying on the retired todo loop.
          */
          const validation = await obsNet("slot:dispatch-guard", () => this.validateTaskFilesystem(task));
          if (!validation.valid) {
            schedulerLog.warn(`Task ${task.id} filesystem validation failed: ${validation.reason}`);
            /*
            FNXC:WorkflowScheduling 2026-08-01-18:47:
            Missing/empty PROMPT used to rebound with unbounded needs-replan writes (FN-8704
            storm twin). Share the planning recovery budget: backoff while attempts remain,
            then park failed so a broken task dir cannot spin forever. The status write is
            still what makes triage rediscover a card whose replan column equals its current column.
            */
            const decision = computeRecoveryDecision({
              recoveryRetryCount: task.recoveryRetryCount,
              nextRecoveryAt: task.nextRecoveryAt,
            });
            if (!decision.shouldRetry) {
              /*
              FNXC:RecoveryOwnership 2026-10-06-15:28:
              An unreadable planning artifact needs a fresh role-owned replan, not a failed
              card. Reset only the bounded cadence and preserve the current lane so triage
              can recreate the specification through its normal lifecycle fence.
              */
              const message = `Filesystem validation exhausted its retry cadence; scheduling a fresh in-place replan.`;
              await authority.fence.performWrite("lifecycle", () => this.store.updateTask(task.id, {
                status: "needs-replan",
                error: null,
                recoveryRetryCount: null,
                recoveryDisposition: "escalated-reseed",
                nextRecoveryAt: null,
              }));
              await authority.fence.performWrite("log", () => this.store.logEntry(task.id, message, validation.reason));
              return refuseReservation(pass, task.id, { gate: "filesystem-validation" });
            }
            const attempt = decision.nextState.recoveryRetryCount ?? MAX_RECOVERY_RETRIES;
            await authority.fence.performWrite("lifecycle", () => this.store.updateTask(task.id, {
              status: "needs-replan",
              error: null,
              recoveryRetryCount: decision.nextState.recoveryRetryCount,
              nextRecoveryAt: decision.nextState.nextRecoveryAt,
            }));
            await authority.fence.performWrite("log", () => this.store.logEntry(
              task.id,
              `Task retained in ${task.column} for in-place specification repair — filesystem validation failed (attempt ${attempt}/${MAX_RECOVERY_RETRIES} in ${formatDelay(decision.delayMs)})`,
              validation.reason,
            ));
            return refuseReservation(pass, task.id, { gate: "filesystem-validation" });
          }

          if (typeof this.store.getTasksDir === "function") {
            const promptPath = getPromptPath(this.store.getTasksDir(), task.id);
            /*
            FNXC:HoldReleaseSlotResidual 2026-11-18-00:26 (RUFU-719 Step 2):
            The staleness leg (PROMPT.md mtime read + dedicated-planner-column IR resolve) runs on every
            eligible card and was wholly un-attributed before RUFU-719. Named `slot:staleness`; it takes no
            pass and records no sweep bucket, so a full recorder equals its exclusive cost.
            */
            const staleness = await obs("slot:staleness", async () => evaluateSpecStaleness({
              settings,
              promptPath,
              task,
              plannerColumns: await resolveDedicatedPlannerColumnsForTask(this.store, task.id, wipIrCache, selectionCache),
            }));
            if (staleness.isStale) {
              schedulerLog.warn(`Task ${task.id} specification is stale — ${staleness.reason}`);
              /*
              FNXC:PlanReplanSessionBudget 2026-09-21-10:45 (RUFU-251):
              The staleness rebound used to be a bare `needs-replan` write with no counter and no
              backoff. Staleness is measured by PROMPT.md's mtime, so a planner session that returns
              the specification unchanged — which is exactly what a Plan Review `REVISE` episode asks
              for when the planner considers the spec already correct — leaves the card stale forever
              and the scheduler rebounded it on every pass. Share the planning recovery budget like the
              filesystem-validation rebound above: backoff while attempts remain, then park `failed`
              with a greppable prefix so a spec that cannot be rewritten stops looping. A genuine
              rewrite refreshes the mtime and successful planning clears the counter.
              */
              const stalenessDecision = computeRecoveryDecision({
                recoveryRetryCount: task.recoveryRetryCount,
                nextRecoveryAt: task.nextRecoveryAt,
              });
              if (!stalenessDecision.shouldRetry) {
                const error = `SPEC_STALENESS_RECOVERY_EXHAUSTED: specification stayed stale (${staleness.reason}) after ${MAX_RECOVERY_RETRIES} automatic replans.`;
                /*
                FNXC:PumpGuardFence 2026-12-12-21:48 (RUFU-593 code review P2):
                This write sits after awaits inside the per-candidate body, so a superseded
                pass could reach it after its fence was revoked. Route it through the
                candidate's write fence like the sibling rebound writes above, so a
                superseded scheduler pass cannot stamp a card's status after eviction.
                */
                await authority.fence.performWrite("lifecycle", () => this.store.updateTask(task.id, {
                  status: "failed",
                  error,
                  recoveryRetryCount: null,
                  nextRecoveryAt: null,
                }));
                await authority.fence.performWrite("log", () => this.store.logEntry(task.id, error, staleness.reason));
                return refuseReservation(pass, task.id, { gate: "spec-staleness" });
              }
              const stalenessAttempt = stalenessDecision.nextState.recoveryRetryCount ?? MAX_RECOVERY_RETRIES;
              await authority.fence.performWrite("lifecycle", () => this.store.updateTask(task.id, {
                status: "needs-replan",
                error: null,
                recoveryRetryCount: stalenessDecision.nextState.recoveryRetryCount,
                nextRecoveryAt: stalenessDecision.nextState.nextRecoveryAt,
              }));
              await authority.fence.performWrite("log", () => this.store.logEntry(
                task.id,
                `Task retained in ${task.column} for in-place specification repair — specification is stale (attempt ${stalenessAttempt}/${MAX_RECOVERY_RETRIES} in ${formatDelay(stalenessDecision.delayMs)})`,
                staleness.reason,
              ));
              return refuseReservation(pass, task.id, { gate: "spec-staleness" });
            }
          }

          /*
          FNXC:HoldReleaseSlotResidual 2026-11-18-00:26 (RUFU-719 Step 2):
          The re-read of the live row and the assignee-availability probe were both un-attributed; naming
          them makes the two per-card store reads the reservation always pays visible on the line rather
          than pooled into the residual. That step's note called this read "the ~1 ms measured per
          reservation" — the measurement is now four orders of magnitude off and the number is retired
          rather than reworded.

          FNXC:ReservationFreshRead 2026-12-02-10:18 (RUFU-1296 diagnosis):
          This leg reads the live row to catch a column change or a pause that happened after the pass
          snapshotted the board, and it consumes six persisted columns. It was calling `store.getTask()`,
          which is the DETAIL read: per-task advisory lock + the card's whole History + `getSettingsFast`
          + the merge queue + the card's workflow IR and selection + four stall signals. Measured live on
          the RunFusion project 2026-12-02 the `slot:fresh-read` child sampled 10 175 ms and 23 037 ms
          inside a `SWEEP_BUDGET_MS` of 10 000, so one card could alone spend the whole sweep budget and
          the pass reported `budget-truncated unevaluated=1075` over 1076 tasks — one evaluated card per
          beat, which is what makes the hold-release fairness queue report `fairness-advanced=0` forever.
          `getTaskRow` is the same row without the lock or the hydrations.

          The fallback is a store shape, not a behaviour: a minimal or extension store that predates
          `getTaskRow` keeps the old detail read (same compatibility rule `updateTaskAtomic` and
          `transitionQueuedEpisode` follow in this file), and `.catch(() => null)` gives it the null-on-
          missing answer the lite read returns natively — a card soft-deleted mid-pass used to throw out
          of the reservation leg, which had no `catch` here.
          */
          const readReservationFreshRow = typeof this.store.getTaskRow === "function"
            ? () => this.store.getTaskRow(task.id)
            : () => this.store.getTask(task.id).catch(() => null);
          const freshTask = await obs("slot:fresh-read", readReservationFreshRow);
          if (!freshTask || freshTask.column !== task.column || freshTask.paused || freshTask.userPaused) {
            if (freshTask?.userPaused === true && freshTask.status !== "queued") {
              await authority.fence.performWrite("lifecycle", () => this.store.updateTask(task.id, { status: "queued" }));
              await this.logDispatchQueuedReason(task.id, "queued — user paused (manual move to todo)");
            }
            return refuseReservation(pass, task.id, { gate: "stale-snapshot" });
          }
          let observedOverlapBlockedBy = freshTask.overlapBlockedBy ?? null;

          const reservedAssigneeId = freshTask.assignedAgentId ?? null;
          const assigneeAvailable = await obs("slot:assignee", () => this.isTaskAssigneeAvailable(freshTask));
          if (!assigneeAvailable) {
            const ownerId = freshTask.assignedAgentId!;
            const agents = this.options.agentStore;
            if (agents && !freshTask.checkedOutBy && !executingTaskLock.has(task.id)
              && activeSessionRegistry.pathsForTask(task.id).length === 0
              && this.options.hasActiveAgentExecution?.(ownerId) !== true
              && !await agents.getActiveHeartbeatRun(ownerId)) {
              await agents.handoffTaskToWorkflowExecutor(ownerId, task.id, undefined, { requireUnavailableOwner: true });
            }
            // The handoff emits task:updated. Admit only a fresh pass, never the stale assigned snapshot.
            return refuseReservation(pass, task.id, { gate: "assignee-unavailable" });
          }

          if (freshTask.checkedOutBy && this.options.leaseManager) {
            /*
            FNXC:HoldReleaseSlotResidual 2026-11-18-00:26 (RUFU-719 Step 2):
            RUFU-698 printed `slot:lease-write` in the detail group but NOTHING ever recorded it, so the
            name always showed as absent even when a stale checkout lease made the recovery the single most
            expensive read in the leg. It is now the recorder for the abandoned-lease recovery itself. The
            blocked-dispatch refusal writes after it are rare and stay in the residual.
            */
            const recovered = await obs("slot:lease-write", () => this.options.leaseManager!.recoverAbandonedLease(
              freshTask.id,
              "scheduler detected stale todo lease",
              { preserveProgress: true },
            ));
            if (!recovered) {
              await this.options.leaseManager.reconcileLeaseRow(freshTask.id);
              await authority.fence.performWrite("lifecycle", () => this.store.updateTask(freshTask.id, { status: "queued" }));
              await this.logDispatchQueuedReason(freshTask.id, "queued — checkout lease recovery blocked dispatch");
              return refuseReservation(pass, task.id, { gate: "checkout-lease-recovery" });
            }
          }

          /*
          FNXC:HoldReleaseSlotResidual 2026-11-18-00:26 (RUFU-719 Step 3):
          THE CUT. The mid-pass `getSettings` was the reservation leg's dominant per-card read — one store
          round-trip for every eligible card, each returning the SAME project-wide settings. All three
          consumers of its result (the `globalPause`/`enginePaused` flags, the dispatch-oscillation
          thresholds, and `planApprovalMode`) are project-level and identical across the pass, and the sweep
          already read them ONCE at its top into `pass.settings`. Reuse that snapshot and re-read only once
          `PAUSE_CHECK_RECHECK_MS` of sweep-clock has elapsed, so a mid-pass pause flip is still caught within
          the interval (≤ that many real ms live) while N reads collapse to ~1 per pass. `settings` (the
          schedule-top read) already feeds `resolveEffectiveNode` right below, so the leg was mixing a
          per-card re-read with a pass-level snapshot of the same object; this makes the snapshot the single
          source. Aligns with RUFU-209's pass-memo rule — a mid-pass change to a stable project input defers
          a release to the next pass at worst, never forces one. The remaining reads stay named
          `slot:pause-check`, so the cut is visible (a few ms per long pass) rather than silent.
          */
          const PAUSE_CHECK_RECHECK_MS = 250;
          let latestSettings = pass?.settings;
          if (!latestSettings || (pass && pass.now() - (pass.settingsCheckedAtMs ?? Number.NEGATIVE_INFINITY) >= PAUSE_CHECK_RECHECK_MS)) {
            latestSettings = await obs("slot:pause-check", () => this.store.getSettings());
            if (pass) { pass.settings = latestSettings; pass.settingsCheckedAtMs = pass.now(); }
          }
          if (latestSettings.globalPause) {
            schedulerLog.log(`Task ${task.id} dispatch aborted — globalPause became active mid-pass`);
            return refuseReservation(pass, task.id, { gate: "global-pause" });
          }
          if (latestSettings.enginePaused) {
            schedulerLog.log(`Task ${task.id} dispatch aborted — enginePaused became active mid-pass`);
            return refuseReservation(pass, task.id, { gate: "engine-pause" });
          }

          let effectiveNode = resolveEffectiveNode(freshTask, settings);
          logTaskRouting(task.id, effectiveNode);

          /*
          FNXC:SlaveScopedDispatch 2026-12-09-14:58 (RUFU-1412):
          A scoped worker (its registry identity resolves to a type="remote" row) must never race
          the master engine for the whole board: an unrouted task is the MASTER's, and winning its
          claim would execute non-delegated work on worker hardware. Defer here, silently - the
          deferral is the worker's normal state, not an anomaly, so no History line is written and
          the routed-elsewhere refusal below stays the only card-narrated node refusal. The refusal
          rides the same gate vocabulary ("node-routing") because it IS node-routing policy: the
          worker scopes its admission to its own routed set. Fail-safe direction: a process that
          cannot resolve a remote identity never sets the flag and keeps the exact pre-existing
          behavior, so a misconfigured node behaves as a master instead of idling.
          */
          if (this.options.isSlaveMode?.() === true && effectiveNode.nodeId === undefined) {
            schedulerLog.debug(`Task ${task.id} deferred by slave scope - unrouted tasks stay with the master engine`);
            return refuseReservation(pass, task.id, { gate: "node-routing" });
          }

          if (effectiveNode.nodeId !== undefined && this.options.validateNodeDispatch) {
            /*
            FNXC:HoldReleaseSlotResidual 2026-11-18-00:26 (RUFU-719 Step 2):
            `resolveEffectiveNode`/`getNodeHealth` are synchronous; the only per-card await in the routing
            leg is `validateNodeDispatch`, which was un-attributed. Named `slot:node-routing`; the audits
            and log writes on the block/park branches are rare and stay in the residual.
            */
            const nodeValidation = await obs("slot:node-routing", () => this.options.validateNodeDispatch!(effectiveNode.nodeId!));
            if (!nodeValidation.allowed) {
              if (!this.wasNodeDispatchValidationBlocked.has(task.id)) {
                this.wasNodeDispatchValidationBlocked.add(task.id);
                schedulerLog.log(`Task ${task.id} dispatch blocked — ${nodeValidation.reason}`);
                await this.store.logEntry(task.id, nodeValidation.reason);
              }
              return refuseReservation(pass, task.id, { gate: "node-routing" });
            }
            this.wasNodeDispatchValidationBlocked.delete(task.id);
          }

          if (effectiveNode.nodeId !== undefined && this.options.nodeHealthMonitor) {
            const localNodeId = this.options.localNodeId ?? "local";
            if (freshTask.checkoutNodeId && freshTask.checkedOutBy && freshTask.checkoutNodeId !== localNodeId) {
              const ownerNodeHealth = this.options.nodeHealthMonitor.getNodeHealth(freshTask.checkoutNodeId);
              const handoffDecision = decideOwningNodeHandoff({
                task: freshTask,
                ownerNodeId: freshTask.checkoutNodeId,
                ownerNodeHealth,
                localNodeId,
                handoffPolicy: settings.owningNodeHandoffPolicy,
              });

              if (handoffDecision.action === "park") {
                if (!this.wasNodeBlocked.has(task.id)) {
                  this.wasNodeBlocked.add(task.id);
                  if (ownerNodeHealth === "offline" || ownerNodeHealth === "error" || ownerNodeHealth === "online") {
                    await this.emitNodeUnreachableRecoveryAudit(freshTask, {
                      ownerNodeId: freshTask.checkoutNodeId,
                      ownerNodeHealth,
                      handoffAction: handoffDecision.action,
                      handoffReason: handoffDecision.reason,
                      decisionPath: "scheduler-handoff-park",
                      newColumn: freshTask.column,
                      dispatchNodeBefore: effectiveNode.nodeId,
                      dispatchNodeAfter: effectiveNode.nodeId,
                    });
                  }
                  const reason = `Owning-node handoff parked dispatch: ${handoffDecision.reason}`;
                  schedulerLog.log(`Task ${task.id} dispatch blocked — ${reason}`);
                  await this.store.logEntry(task.id, reason);
                  try {
                    await emitBoundedRunAudit(this.store, {
                      taskId: freshTask.id,
                      agentId: "scheduler",
                      runId: generateSyntheticRunId("scheduler", freshTask.id),
                      domain: "database",
                      mutationType: "node:handoff:parked",
                      target: freshTask.id,
                      metadata: {
                        taskId: freshTask.id,
                        ownerNodeId: freshTask.checkoutNodeId,
                        ownerNodeHealth:
                          ownerNodeHealth === "offline" || ownerNodeHealth === "error" || ownerNodeHealth === "online"
                            ? ownerNodeHealth
                            : "unknown",
                        localNodeId,
                        handoffPolicy: settings.owningNodeHandoffPolicy,
                        decisionReason: handoffDecision.reason,
                        source: "scheduler.dispatch",
                      },
                    }, { log: schedulerLog });
                  } catch (error) {
                    schedulerLog.warn(`Task ${task.id} failed to emit node:handoff:parked audit: ${error instanceof Error ? error.message : String(error)}`);
                  }
                }
                return refuseReservation(pass, task.id, { gate: "node-handoff-park" });
              }

              await this.store.logEntry(task.id, `Owning-node handoff applied: ${handoffDecision.reason}`);
              try {
                await emitBoundedRunAudit(this.store, {
                  taskId: freshTask.id,
                  agentId: "scheduler",
                  runId: generateSyntheticRunId("scheduler", freshTask.id),
                  domain: "database",
                  mutationType: handoffDecision.action === "reassign-local" ? "node:handoff:reassign-local" : "node:handoff:reassign-any",
                  target: freshTask.id,
                  metadata: {
                    taskId: freshTask.id,
                    ownerNodeId: freshTask.checkoutNodeId,
                    ownerNodeHealth:
                      ownerNodeHealth === "offline" || ownerNodeHealth === "error" || ownerNodeHealth === "online"
                        ? ownerNodeHealth
                        : "unknown",
                    localNodeId,
                    handoffPolicy: settings.owningNodeHandoffPolicy,
                    decisionReason: handoffDecision.reason,
                    source: "scheduler.dispatch",
                  },
                }, { log: schedulerLog });
              } catch (error) {
                schedulerLog.warn(`Task ${task.id} failed to emit node:handoff audit: ${error instanceof Error ? error.message : String(error)}`);
              }
              const dispatchNodeBefore = effectiveNode.nodeId;
              if (handoffDecision.action === "reassign-local") {
                effectiveNode = { nodeId: undefined, source: "local" };
              }
              if (ownerNodeHealth === "offline" || ownerNodeHealth === "error" || ownerNodeHealth === "online") {
                await this.emitNodeUnreachableRecoveryAudit(freshTask, {
                  ownerNodeId: freshTask.checkoutNodeId,
                  ownerNodeHealth,
                  handoffAction: handoffDecision.action,
                  handoffReason: handoffDecision.reason,
                  decisionPath:
                    handoffDecision.action === "reassign-local"
                      ? "scheduler-handoff-reassign-local"
                      : "scheduler-handoff-reassign-any",
                  newColumn: freshTask.column,
                  dispatchNodeBefore,
                  dispatchNodeAfter: effectiveNode.nodeId,
                });
              }
            }

            if (effectiveNode.nodeId !== undefined) {
              const nodeHealth = this.options.nodeHealthMonitor.getNodeHealth(effectiveNode.nodeId);
              const decision = applyUnavailableNodePolicy({
                effectiveNode,
                nodeHealth,
                policy: settings.unavailableNodePolicy,
              });
              if (!decision.allowed) {
                if (!this.wasNodeBlocked.has(task.id)) {
                  this.wasNodeBlocked.add(task.id);
                  schedulerLog.log(`Task ${task.id} dispatch blocked — ${decision.reason}`);
                  await this.store.logEntry(task.id, decision.reason);
                }
                return refuseReservation(pass, task.id, { gate: "node-unavailable" });
              }
              this.wasNodeBlocked.delete(task.id);
              if (decision.fallbackToLocal) {
                schedulerLog.log(`Task ${task.id} falling back to local — ${decision.reason}`);
                await this.store.logEntry(task.id, decision.reason);
                effectiveNode = { nodeId: undefined, source: "local" };
              }
            }
          }

          this.wasPermanentAgentUnavailable.delete(task.id);

          const oscillationSettings = latestSettings as Settings & {
            dispatchOscillationSettleMs?: number;
            dispatchOscillationThreshold?: number;
            dispatchOscillationWindowMs?: number;
          };
          const dispatchSettleMs = oscillationSettings.dispatchOscillationSettleMs
            ?? DEFAULT_DISPATCH_OSCILLATION_SETTLE_MS;
          const dispatchOscillationThreshold = oscillationSettings.dispatchOscillationThreshold
            ?? DEFAULT_DISPATCH_OSCILLATION_THRESHOLD;
          const dispatchOscillationWindowMs = oscillationSettings.dispatchOscillationWindowMs
            ?? DEFAULT_DISPATCH_OSCILLATION_WINDOW_MS;
          const recentEngineTodoMovedAt = this.recentEngineTodoRequeues.get(task.id);
          if (recentEngineTodoMovedAt) {
            if (freshTask.columnMovedAt !== recentEngineTodoMovedAt) {
              this.recentEngineTodoRequeues.delete(task.id);
            } else {
              const movedAtMs = Date.parse(recentEngineTodoMovedAt);
              const settleAgeMs = Number.isFinite(movedAtMs) ? Math.max(0, Date.now() - movedAtMs) : dispatchSettleMs;
              if (settleAgeMs < dispatchSettleMs) {
                schedulerLog.log(`Task ${task.id} was engine-requeued ${settleAgeMs}ms ago — waiting ${dispatchSettleMs}ms settle window before redispatch`);
                return refuseReservation(pass, task.id, { gate: "oscillation-settle" });
              }
              this.recentEngineTodoRequeues.delete(task.id);
            }
          }

          const dispatchTimestamp = new Date().toISOString();
          const lastDispatchAtMs = freshTask.lastDispatchAt ? Date.parse(freshTask.lastDispatchAt) : Number.NaN;
          const priorDispatchWithinWindow = Number.isFinite(lastDispatchAtMs)
            && Date.now() - lastDispatchAtMs <= dispatchOscillationWindowMs;
          const nextDispatchStormCount = priorDispatchWithinWindow
            ? (freshTask.dispatchStormCount ?? 0) + 1
            : 1;
          if (nextDispatchStormCount > dispatchOscillationThreshold) {
            const oscillationError = freshTask.error
              ?? `DISPATCH_OSCILLATION: detected ${nextDispatchStormCount} todo↔in-progress cycles within ${dispatchOscillationWindowMs}ms. Task auto-paused for operator review.`;
            await this.store.updateTask(task.id, {
              dispatchStormCount: nextDispatchStormCount,
              lastDispatchAt: dispatchTimestamp,
              paused: true,
              pausedReason: "dispatch-oscillation",
              status: freshTask.status ?? "queued",
              error: oscillationError,
            });
            await this.store.logEntry(
              task.id,
              `Dispatch oscillation auto-paused after ${nextDispatchStormCount} cycles within ${dispatchOscillationWindowMs}ms`,
            );
            await this.store.appendAgentLog?.(
              task.id,
              "Dispatch oscillation detected — task auto-paused for operator review",
              "text",
              `cycleCount=${nextDispatchStormCount} windowMs=${dispatchOscillationWindowMs}`,
            );
            await emitBoundedRunAudit(this.store, {
              taskId: task.id,
              agentId: "scheduler",
              runId: generateSyntheticRunId("scheduler-dispatch-oscillation", task.id),
              domain: "database",
              mutationType: "task:dispatch-oscillation-terminalized",
              target: task.id,
              metadata: {
                taskId: task.id,
                cycleCount: nextDispatchStormCount,
                windowMs: dispatchOscillationWindowMs,
                lastMoveSource: recentEngineTodoMovedAt ? "engine" : "scheduler",
              },
            }, { log: schedulerLog });
            schedulerLog.warn(`Task ${task.id} auto-paused after dispatch oscillation threshold ${dispatchOscillationThreshold} was exceeded (${nextDispatchStormCount} cycles)`);
            return refuseReservation(pass, task.id, { gate: "dispatch-oscillation" });
          }

          /*
          FNXC:MissionSymbolAdmission 2026-07-31-12:00:
          FN-8306 blocks mission-linked work before any file-scope or work-slot
          reservation unless the canonical lineage predicate is satisfied. A
          symbol-lock candidate bypasses coarse overlap only; every capacity,
          checkout, dependency, and semaphore gate below still applies.
          */
          /*
          FNXC:HoldReleaseSlotResidual 2026-11-18-00:26 (RUFU-719 Step 2):
          `decideMissionSymbolAdmission` re-derives the canonical lineage (mission/feature/slice reads +
          plan-approval check) for every candidate and was un-attributed. Named `slot:mission-admission`.
          */
          const missionAdmission = await obs("slot:mission-admission", () => decideMissionSymbolAdmission(
            freshTask,
            this.options.missionStore,
            { planApprovalRequired: latestSettings.planApprovalMode === "require-all" },
          ));
          if (missionAdmission.kind === "lineage-blocked") {
            if (observedOverlapBlockedBy) {
              const cleared = await clearObservedOverlapIfStillStale(freshTask, observedOverlapBlockedBy);
              if (cleared) observedOverlapBlockedBy = null;
            }
            await authority.fence.performWrite("lifecycle", () => this.store.updateTask(task.id, { status: "queued", blockedBy: null }));
            await this.logDispatchQueuedReason(task.id, `queued — mission lineage blocked: ${missionAdmission.reason}`);
            return refuseReservation(pass, task.id, { gate: "mission-lineage" });
          }

          if (settings.groupOverlappingFiles && missionAdmission.kind === "coarse-fallback") {
            const taskScope = await obs("slot:scope", () => getFilteredFileScope(task));
            if (taskScope.length > 0 && !isCoordinationOnlyTask(task, taskScope)) {
              const overlapLease = await obs("slot:scope", () => findOverlappingFileScopeLease(task, taskScope));

              if (overlapLease) {
                await this.transitionQueuedEpisode(task, {
                  signature: `file-scope:${overlapLease.id}`,
                  blockedBy: null,
                  overlapBlockedBy: overlapLease.id,
                  action: `queued — waiting for ${overlapLease.kind} file-scope lease ${overlapLease.id} (column=${overlapLease.column}, lease=${overlapLease.kind})`,
                });
                await this.rollbackRunningAgentsForQueuedTodoTask(task.id);
                /*
                FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
                This is the branch the whole card was measured from. It already named `overlapLease.id` in the
                card's own History line, so the holder is forwarded rather than invented, and NO occupancy is:
                this gate arbitrates a lease over files, has no count of anything, and must not be reported with
                another gate's numbers. Until now the sweep had nothing to read here and labelled the refusal
                "a slot was found but the move was refused", then stapled the pool's 3-of-10 sample to it.
                */
                return refuseReservation(pass, task.id, { gate: "file-scope-lease", holders: [overlapLease.id] });
              }

              if (observedOverlapBlockedBy) {
                const cleared = await clearObservedOverlapIfStillStale(freshTask, observedOverlapBlockedBy);
                if (cleared) observedOverlapBlockedBy = null;
              }

              priorActiveScope = activeScopes.get(task.id);
              priorActiveScopeColumn = activeScopeColumns.get(task.id);
              priorDormantScope = dormantScopes.get(task.id);
              priorDormantScopeColumn = dormantScopeColumns.get(task.id);
              priorLeaseWaiverIds = leaseWaiverIds.get(task.id);
              dormantScopes.delete(task.id);
              dormantScopeColumns.delete(task.id);
              /*
              FNXC:OverlapScheduling 2026-08-29-05:49:
              The in-pass reservation is active before the executor creates a worktree. Remove any
              dormant predecessor first so a promoted holder cannot occupy both tiers and accidentally
              block a peer twice during the same scheduling pass.
              */
              activeScopes.set(task.id, taskScope);
              activeScopeColumns.set(task.id, "in-progress");
              leaseWaiverIds.set(task.id, []);
              reservedScope = true;
            } else if (observedOverlapBlockedBy) {
              const cleared = await clearObservedOverlapIfStillStale(freshTask, observedOverlapBlockedBy);
              if (cleared) observedOverlapBlockedBy = null;
              if (isCoordinationOnlyTask(task, taskScope)) {
                await this.store.logEntry(
                  task.id,
                  "coordination/no-commit task bypassed non-implementation overlap lease",
                );
              }
            }
          }

          /*
          FNXC:WorktreeCapacity 2026-08-01-04:38:
          Serialize the workflow scheduler's direct hold release with planning and merge admission.
          All three lanes count the same active population, so independent snapshots must not each
          claim the final slot. The reservation remains until the executor observes the persisted
          WIP row and takes the handoff.

          FNXC:CapacitySlotCost 2026-10-16-20:50 (RUFU-698 Step 2):
          The snapshot itself now lives at pass scope (one derivation per sweep pass, see
          `getPassClaimSnapshot`) and every consumer here reads it through `claimsIncludingThisPass`, so
          the shared baseline still reports the cards this very pass admitted. Only the closure-local memo
          was removed; the serialization and the reservation lifetime are unchanged.
          */
          let projectSlotReserved = false;
          /*
          FNXC:HoldReleaseSlotResidual 2026-11-18-00:26 (RUFU-719 Step 2):
          `slot:admission` is a PARENT: its `admitNext` invokes the `claimed`/`claimedTaskIds` callbacks
          synchronously inside the admission window, and those callbacks are the separately-timed
          `slot:claim-snapshot` child. Recorded FULL it would contain the claim snapshot a second time, so
          `sum(slotChildren)` would exceed `slot`. `obsNet` reports only the coordinator's own drain time,
          which is what makes the two reconcilable and lets Step 3 tell the claim read apart from the drain.
          */
          /*
          FNXC:ConcurrencyAdmission 2026-12-05-02:58 (RUFU-879): honour a carried handoff BEFORE asking.
          A cross-lane admission can hand this lane capacity for a card its own pass has not spent yet.
          When the pass then meets that card, asking `admitNext` again cannot produce an honest answer: the
          card's own outstanding reservation is counted by `occupiedCount`, so the card would be refused
          by the very capacity its handoff took — it starves behind itself — while the alternative reading,
          letting the second admission complete, acquires a SECOND host permit for one card that nothing
          ever returns. So the lane ASKS the coordinator rather than re-asking it, and spends what it
          already holds. `hasReservationFor` reads the same registry `admitNext` writes, which is what
          keeps the answer from ever disagreeing with the state that decides admission.

          Honouring is gated on the one dimension the admitting lane was entitled to skip. A planning
          admission passes no `worktreeGate` at all, because planning consumes no checkout, so it can
          grant an execute card a slot this project has no checkout for; spending the handoff then would
          push the project past its checkout cap. A card with no checkout room therefore does NOT honour:
          it falls through to the ordinary admission and is declined by the gate exactly as it always was,
          and the pass-end belt ends the unusable claim at pass end instead of leaving it open.
          */
          let handoffHonoured = false;
          if (
            this.executeHandoffs.has(task.id)
            && projectAdmissionCoordinator.hasReservationFor(this.store.getRootDir(), task.id)
          ) {
            const checkoutRoom = maxWorktrees === null
              || (await obs("slot:claim-snapshot", claimsIncludingThisPass)).worktree.count < maxWorktrees;
            if (checkoutRoom) {
              handoffHonoured = true;
              /*
                The handoff already holds both halves of what a successful admission would have taken — the
                project reservation and the pre-held executor slot with its host permit — so the pass is
                marked as owning the slot exactly as `start` below marks it. Nothing is acquired here, and
                nothing may be released here either: the end of that claim belongs to `retireExecuteHandoff`
                or to the transfer in the released loop, never to this closure's unwind.
              */
              projectSlotReserved = true;
            }
          }
          let admittedTaskId: string | undefined;
          if (!handoffHonoured) {
          admittedTaskId = await obsNet("slot:admission", () => projectAdmissionCoordinator.admitNext({
            projectId: this.store.getRootDir(),
            maxConcurrent: activeTaskLimit,
            claimed: async () => (await obs("slot:claim-snapshot", claimsIncludingThisPass)).agent.count,
            claimedTaskIds: async () => (await obs("slot:claim-snapshot", claimsIncludingThisPass)).agent.ids,
            ...(maxWorktrees === null ? {} : {
              worktreeGate: {
                limit: maxWorktrees,
                claimed: async () => (await obs("slot:claim-snapshot", claimsIncludingThisPass)).worktree.count,
                claimedTaskIds: async () => (await obs("slot:claim-snapshot", claimsIncludingThisPass)).worktree.ids,
              },
            }),
            semaphore: this.options.semaphore,
            refresh: async () => [{
              taskId: task.id,
              projectId: this.store.getRootDir(),
              lane: "execute",
              consumesWorktree: true,
              createdAt: task.createdAt,
              // FNXC:TaskQueueOrder 2026-09-17-12:07: Boost scope travels with the candidate.
              column: task.column,
              ...(task.columnMovedAt ? { columnMovedAt: task.columnMovedAt } : {}),
              ...(task.queueBoost ? { queueBoost: task.queueBoost } : {}),
              /*
              FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593 Design lock A):
              The admission handoff is the scheduler's real mutation seam: `reserve` takes an executor slot and
              `start` marks the project slot held. A revoked pass may not take either — the slot would be
              registered against a pass that no longer exists to release it, and its successor inherits a
              phantom claim. The throw lands inside the coordinator's own try, which unwinds the reservation
              it already made.
              */
              reserve: () => {
                authority.fence.assertSideEffectsOwned("reservation");
                return registerPreHeldExecutorSlot(task.id, this.options.semaphore !== undefined);
              },
              start: async () => {
                authority.fence.assertSideEffectsOwned("dispatch");
                projectSlotReserved = true;
                return true;
              },
            }],
          }));
          }
          if (!projectSlotReserved) {
            releaseReservedScope();
            /*
            FNXC:ConcurrencyAdmission 2026-12-05-01:38 (RUFU-879):
            The ONE point where this pass knows "a ready execute card asked the coordinator for capacity
            and was told no". Both arms of this branch qualify and both must be recorded: `exhausted` is a
            full gate, and a card that lost the slot to a higher-priority admission is precisely the card
            FN-509 exists to protect from being overtaken, so hiding it from the lane view would hide the
            population the fairness ranking is supposed to serve.

            Recording at the branch head, rather than at the 19 `refuseReservation` call sites above, is
            deliberate: every one of those sits BEFORE `admitNext`, so a single line here collects exactly
            the admission-gate population and cannot quietly absorb a new upstream gate later.
            */
            if (!capacityDeclined.includes(task.id)) {
              capacityDeclined.push(task.id);
              capacityDeclinedCandidates.push(this.executeLaneCandidate(this.store.getRootDir(), task));
            }
            /*
            FNXC:WorktreeCapacity 2026-08-08-04:17:
            A scheduler candidate can lose one serialized admission pass because a higher-priority
            merge/planning provider was selected, even with a free slot. Only call it exhaustion
            after the coordinator admitted nobody and report the fresh canonical holder snapshot
            that made that decision; the pre-sweep snapshot is diagnostic-only and can be stale.
            */
            /*
            FNXC:WorktreeCapacity 2026-08-08-04:17:
            A scheduler candidate can lose one serialized admission pass because a higher-priority
            merge/planning provider was selected, even with a free slot. Only call it exhaustion
            after the coordinator admitted nobody and report the canonical holder snapshot that made
            that decision. Since RUFU-698 that snapshot is the pass-scoped baseline UNIONED with this
            pass's own admissions, so the reported population still names every card that took a slot
            in this pass — it is no longer the pre-sweep snapshot the comment warns about, and it is
            not re-derived per candidate, which was the cost this refusal path paid on every card.
            */
            const freshClaims = await obs("slot:refusal-diagnostic", () => claimsIncludingThisPass());
            const exhausted = admittedTaskId === undefined;
            const freshDiagnostic = computeConcurrencyGateDiagnostic({
              agentSlots: freshClaims.agent.count,
              maxConcurrent,
              activeWorktrees: freshClaims.worktree.count,
              maxWorktrees,
              worktreeHolderTaskIds: freshClaims.worktree.ids,
              semaphore: this.options.semaphore,
              inProgressTaskIds: freshClaims.agent.ids,
              topLevelClaimedSlots: freshClaims.agent.count,
            });
            const reason = exhausted
              ? formatConcurrencyLimitReason(freshDiagnostic)
              : `queued — higher-priority lifecycle admission started: task=${admittedTaskId}`;
            await authority.fence.performWrite("lifecycle", () => this.store.updateTask(task.id, { status: "queued" }));
            await this.logDispatchQueuedReason(task.id, reason);
            /*
            FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
            Two different verdicts share this branch and the sentence above already picks between them, so the
            forwarded gate does too: `exhausted` means a concurrency gate is at its limit, while a defined
            `admittedTaskId` means this card LOST the slot to a higher-priority admission. The second is not a
            capacity shortage and must never be reported as one — the same two-shapes-one-label defect RUFU-372
            removed from the audit row, arriving one level down.

            Holders are forwarded, counts deliberately are NOT, and that asymmetry is the point. The holder set
            `computeConcurrencyGateDiagnostic` was just built from is the answer to "who is in my way", and it is
            already in the History sentence. The `used`/`limit` figures are not forwarded because the diagnostic
            reports up to THREE independent limits (`maxConcurrent`, `maxWorktrees`, `semaphore`) and any number of
            them can bind at once — collapsing three measurements into the episode's single occupants/limit pair
            would pick one and present it as the refusal's number, which is this card's defect wearing a
            different hat. The full per-gate breakdown stays where it is complete: the card's History line.
            */
            return refuseReservation(pass, task.id, exhausted
              ? {
                  gate: "concurrency-limit",
                  ...(concurrencyHolders(freshDiagnostic) !== undefined
                    ? { holders: concurrencyHolders(freshDiagnostic) } : {}),
                }
              : { gate: "higher-priority-admission", holders: [admittedTaskId as string] });
          }

          // admitNext acquired and registered the host slot atomically with the
          // project reservation, so this handoff cannot bypass review candidates.
          const sem = this.options.semaphore;

          let acquiredSymbols: string[] | undefined;
          try {
            if (missionAdmission.kind === "symbol-lock") {
            /*
            FNXC:MissionSymbolAdmission 2026-07-31-12:00:
            Acquire after all capacity gates and immediately before hold release;
            the reservation release path below returns this lock if moveTask
            rejects, while a successful move transfers ownership to the task.
            */
              const lockResult = await authority.fence.performWrite("reservation", () => obs("slot:symbol-lock", () => this.store.acquireSymbolLocks(
                missionAdmission.symbols,
                { ownerTaskId: task.id, missionId: freshTask.missionId, featureId: missionAdmission.feature.id, agentId: "scheduler" },
                SYMBOL_LOCK_LEASE_MS,
              )));
              if (!lockResult) {
                /*
                RUFU-593: the fence refused the acquire, so no lock exists to return. This candidate already
                holds the admitted executor slot, so it unwinds exactly what the contention branch below
                unwinds — dropping the slot and the reserved scope — and stops. Writing the card is not this
                pass's to do any more.
                */
                this.executeHandoffs.retire(task.id, "refused");
                if (dropPreHeldExecutorSlot(task.id)) sem?.release();
                releaseReservedScope();
                return null;
              }
              if (!lockResult.acquired) {
                /*
                FNXC:ConcurrencyAdmission 2026-12-05-03:31 (RUFU-879): a handoff refused here still ends here.
                This arm already returns the host slot and the project reservation, but a carried handoff also
                owns this lane's ownership marker and its entry in the published outstanding-claims list. Left
                behind, the marker makes the card look dispatched to every later pass while the view keeps
                promising a claim that no longer exists — and `retireExecuteHandoff` is idempotent and a no-op
                when no carry exists, so wiring it on every unwind site costs nothing to the common case.
                */
                this.executeHandoffs.retire(task.id, "refused");
                if (dropPreHeldExecutorSlot(task.id)) sem?.release();
                releaseReservedScope();
                const conflict = lockResult.conflicts[0];
                if (observedOverlapBlockedBy) {
                  const cleared = await clearObservedOverlapIfStillStale(freshTask, observedOverlapBlockedBy);
                  if (cleared) observedOverlapBlockedBy = null;
                }
                await authority.fence.performWrite("lifecycle", () => this.store.updateTask(task.id, { status: "queued", blockedBy: null }));
                await this.logDispatchQueuedReason(
                  task.id,
                  `queued — symbol contention: symbol=${conflict?.symbolKey ?? "unknown"} holder=${conflict?.ownerTaskId ?? "unknown"}`,
                );
                return refuseReservation(pass, task.id, {
                  gate: "symbol-contention",
                  // The symbol owner this branch already printed to History; absent when the conflict named none.
                  ...(conflict?.ownerTaskId ? { holders: [conflict.ownerTaskId] } : {}),
                });
              }
              acquiredSymbols = missionAdmission.symbols;
              await this.store.logEntry(task.id, `symbol-lock admission acquired: ${missionAdmission.symbols.join(", ")}`);
            }

            dispatchPrepByTaskId.set(task.id, {
              baseBranch: this.resolveBaseBranch(freshTask, tasks, isReviewColumnTask),
              dispatchStormCount: nextDispatchStormCount,
              dispatchTimestamp,
              effectiveNodeId: effectiveNode.nodeId ?? null,
              effectiveNodeSource: effectiveNode.source,
              observedOverlapBlockedBy,
              task: freshTask,
            });

            reservedWorktreeSlots += 1;
            reservedConcurrentSlots += 1;
            let released = false;
            return {
              validateAdmission: async (live) => (live.assignedAgentId ?? null) === reservedAssigneeId
                && await this.isTaskAssigneeAvailable(live),
              release: () => {
                if (released) return;
                released = true;
                // RUFU-879: same rule as the symbol-contention arm — the end of a claim is one function,
                // and this handle is one of the places a claim legitimately ends.
                this.executeHandoffs.retire(task.id, "refused");
                releaseReservedScope();
                reservedWorktreeSlots = releaseReservedSlot(reservedWorktreeSlots);
                reservedConcurrentSlots = releaseReservedSlot(reservedConcurrentSlots);
                dispatchPrepByTaskId.delete(task.id);
                if (dropPreHeldExecutorSlot(task.id)) sem?.release();
                if (acquiredSymbols) {
                  void this.store.releaseSymbolLocks(acquiredSymbols, task.id);
                }
              },
            };
          } catch (error) {
            /*
            FNXC:ConcurrencyAdmission 2026-12-05-03:31 (RUFU-879): the closure's own failure is a fourth end
            for a claim, and `schedule()`'s belt cannot cover it — a throwing sweep returns no result, so the
            projection keeps the previous pass's view and the claim would sit in the carry map across passes.
            The calls below are already idempotent (`dropPreHeldExecutorSlot` reports true only for the call
            that removed the entry), so ending the claim first cannot double-return a permit.
            */
            this.executeHandoffs.retire(task.id, "refused");
            if (dropPreHeldExecutorSlot(task.id)) sem?.release();
            releaseReservedScope();
            if (acquiredSymbols) {
              await this.store.releaseSymbolLocks(acquiredSymbols, task.id).catch(() => undefined);
            }
            throw error;
          }
        },
        allocateWorktree: (task, _reservedNames) =>
          this.planWorktreePath(task, settings),
      });
      for (const taskId of result.released) {
        /*
        FNXC:ConcurrencyAdmission 2026-12-05-01:38 (RUFU-879):
        A carried handoff whose card this pass actually dispatched: the claim TRANSFERS rather than
        ends. The host slot belongs to the executor now (`takePreHeldExecutorSlot` runs in its own
        entry path), so only the ownership marker is dropped — and it must be dropped HERE, because a
        marker left behind would make the pass-end belt release a slot the running agent is mid-use of.
        */
        if (this.executeHandoffs.has(taskId)) this.executeHandoffs.retire(taskId, "dispatched-transfer");
        // The authoritative move has made this task visible to canonical live-task
        // counting; the transient project reservation no longer needs to bridge it.
        projectAdmissionCoordinator.releaseReservation(taskId);
        const prep = dispatchPrepByTaskId.get(taskId);
        if (!prep) continue;
        /*
        FNXC:WorkflowScheduling 2026-06-23-21:49:
        A workflow hold release is not a committed dispatch until moveTask succeeds and appears in result.released. Only then may the scheduler emit "Starting" and clear queued state.

        FNXC:WorkflowScheduling 2026-06-23-22:36:
        Persist dispatch metadata before executor handoff when possible, but isolate update/log failures per task. A metadata failure must not block later released tasks or strand an already released task without onSchedule handoff.
        */
        schedulerLog.log(`Starting ${taskId}: ${prep.task.title || taskId} (deps satisfied)`);
        const latest = await this.store.getTask(taskId).catch(() => null);
        const ownExecNodeId = this.options.getOwnNodeId?.();
        const dispatchUpdate: TaskUpdatePatch = {
          status: null,
          blockedBy: null,
          executionStartBranch: prep.baseBranch ?? undefined,
          effectiveNodeId: prep.effectiveNodeId,
          effectiveNodeSource: prep.effectiveNodeSource as Task["effectiveNodeSource"],
          mergeRetries: 0,
          dispatchStormCount: prep.dispatchStormCount,
          lastDispatchAt: prep.dispatchTimestamp,
          /*
          FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458):
          record WHICH node committed this dispatch. Overwrite-on-re-dispatch is correct: the field
          names the most recent executor, and the node view reads the latest truth, not a history.
          */
          ...(ownExecNodeId ? { executedNodeId: ownExecNodeId } : {}),
        };
        const observedOverlapBlockedBy = prep.observedOverlapBlockedBy;
        const mayClearObservedOverlap = typeof observedOverlapBlockedBy === "string"
          && observedOverlapBlockedBy.trim().length > 0
          && latest?.id === taskId
          && (latest.overlapBlockedBy ?? null) === observedOverlapBlockedBy
          && !await freshOverlapBlockerStillBlocks(latest, observedOverlapBlockedBy);
        let overlapClearApplied = false;
        let persistedTask = latest?.id === taskId ? latest : prep.task;
        const buildDispatchPatch = (live: Task): TaskUpdatePatch => {
          const clearObservedOverlap = mayClearObservedOverlap
            && live.deletedAt == null
            && (live.overlapBlockedBy ?? null) === observedOverlapBlockedBy;
          if (clearObservedOverlap) overlapClearApplied = true;
          return {
            ...dispatchUpdate,
            ...(clearObservedOverlap ? { overlapBlockedBy: null } : {}),
          };
        };
        /*
        FNXC:OverlapScheduling 2026-09-02-04:46:
        Hold → WIP has no workflow-hook overlap clear, so the committed dispatch must scrub the stale
        blocker it actually reserved against. Build the whole metadata patch under the task lock and
        clear only that exact observed id: the executor pre-dispatch gate can stamp a different fresh
        in-place hold between reservation and commit, and that newer edge must reach onSchedule intact.
        */
        try {
          if (typeof this.store.updateTaskAtomic === "function") {
            persistedTask = await this.store.updateTaskAtomic(taskId, buildDispatchPatch);
          } else {
            // Compatibility only for structural test/extension stores; production TaskStore is atomic.
            persistedTask = await this.store.updateTask(taskId, buildDispatchPatch(persistedTask));
          }
        } catch (error) {
          overlapClearApplied = false;
          schedulerLog.error(`Post-release dispatch metadata update failed for ${taskId}:`, error);
        }
        /*
        DELIBERATE-LITERAL — runHoldReleaseSweep has committed this task to its WIP lane before it
        appears in `released`. Keep the legacy WIP fallback on the synthetic handoff shape so an
        isolated post-release read/update failure cannot hand the executor the task's stale hold lane.
        */
        const scheduledTask: Task = {
          ...persistedTask,
          status: undefined,
          blockedBy: undefined,
          executionStartBranch: prep.baseBranch ?? undefined,
          effectiveNodeId: prep.effectiveNodeId ?? undefined,
          effectiveNodeSource: prep.effectiveNodeSource as Task["effectiveNodeSource"],
          mergeRetries: 0,
          dispatchStormCount: prep.dispatchStormCount,
          lastDispatchAt: prep.dispatchTimestamp,
          ...(overlapClearApplied ? { overlapBlockedBy: undefined } : {}),
          column: "in-progress",
        };
        try {
          this.options.onSchedule?.(scheduledTask);
        } catch (error) {
          schedulerLog.error(`onSchedule failed for ${taskId}:`, error);
        }
        this.recentEngineTodoRequeues.delete(taskId);
        this.wasNodeBlocked.delete(taskId);
        this.wasNodeDispatchValidationBlocked.delete(taskId);
        this.wasPermanentAgentUnavailable.delete(taskId);
        this.clearDispatchQueuedReasonMemo(taskId);
        try {
          await this.store.logEntry(taskId, `Node routing resolved: ${prep.effectiveNodeId ?? "local"} (source: ${prep.effectiveNodeSource})`);
        } catch (error) {
          schedulerLog.error(`Post-release dispatch log failed for ${taskId}:`, error);
        }
      }
      lastPassResult = {
        released: result.released,
        held: result.held,
        capacityDeclined,
        capacityDeclinedCandidates,
        // Anything still carried after this pass is a claim its own `finally` is about to end.
        pendingReservations: this.executeHandoffs.state.pendingReservations,
        retiredReservations: 0,
      };
    } catch (error) {
      schedulerLog.error("Hold/release sweep failed:", error);
    }
    /*
    FNXC:ConcurrencyAdmission 2026-12-05-01:38 (RUFU-879):
    `null` means this pass never completed, so it has NO opinion about the lane's ready work; callers
    keep the previous view rather than treating a failed sweep as an empty board. A pass that completed
    and declined nobody publishes an empty list, which is a real answer.
    */
    return lastPassResult;
  }

  /**
   * Handle a mission-linked task column move.
   * Keeps feature state synchronized with task columns across the full task
   * lifecycle, including review/merge transitions and older tasks whose task
   * row has mission/slice metadata but whose feature row lacks taskId.
   */
  private async handleMissionTaskMove(taskId: string, toColumn: import("@fusion/core").ColumnId): Promise<void> {
    if (!this.options.missionStore) return;

    const missionStore = this.options.missionStore;

    try {
      const task = await this.store.getTask(taskId);
      if (!task) {
        return;
      }

      /*
      FNXC:MissionAutoReconcile 2026-08-15-23:43:
      Reconciliation is best-effort repair. Its pre-resolution and post-resolution boundaries
      degrade independently so either failure cannot suppress the FN-5715 mission-execution
      completion trigger, which FN-8948 accidentally stalled.
      */
      if (task.missionId) {
        try {
          await reconcileMissionState({ taskStore: this.store, missionStore }, { missionId: task.missionId, source: "task-move" });
        } catch (error) {
          schedulerLog.warn(`Mission reconciliation failed before resolving task ${taskId}; continuing mission completion handling:`, error);
        }
      }
      const feature = await resolveMissionFeatureForTask(missionStore, task);
      if (!feature) {
        /*
        FNXC:EngineDiagnostics 2026-08-03-05:54:
        Most tasks are not mission-linked. Skipping mission status is the expected steady-state path,
        not an operator-visible event — keep it off the default TUI unless FUSION_DEBUG=scheduler.
        */
        schedulerLog.debug(`No linked feature found for task ${taskId} (sliceId=${task.sliceId ?? "none"}) — skipping mission status update`);
        return;
      }

      if (task.sliceId && feature.sliceId !== task.sliceId) {
        schedulerLog.warn(
          `Task ${taskId} sliceId ${task.sliceId} does not match linked feature ${feature.id} sliceId ${feature.sliceId}; skipping mission update`,
        );
        return;
      }

      const sliceIdBeforeUpdate = feature.sliceId;
      /*
      FNXC:RUFU-075 2026-08-13-03:16:
      FN-8948 routed the task-move feature-status reconciliation through a resolve-missionId ->
      reconcileMissionState authority. That block is a maintenance side-channel and must not gate the
      mission-completion advance below: a missionStore that cannot resolve the mission (does not
      implement getSlice/getMilestone, or genuinely has no mission) should skip reconcile rather than
      abort the completion check. Pre-FN-8948 the completion check ran directly from the resolved
      feature, which is what the scheduler contract (and minimal missionStore mocks) still require.
      */
      let missionId = task.missionId;
      try {
        if (!missionId && typeof missionStore.getSlice === "function") {
          const featureSlice = await missionStore.getSlice(feature.sliceId);
          const milestone =
            featureSlice && typeof missionStore.getMilestone === "function"
              ? await missionStore.getMilestone(featureSlice.milestoneId)
              : undefined;
          missionId = milestone?.missionId;
        }
        if (!missionId) {
          schedulerLog.warn(`Task ${taskId} feature ${feature.id} has no resolvable mission; skipping reconciliation`);
        } else if (missionId !== task.missionId) {
          await reconcileMissionState({ taskStore: this.store, missionStore }, { missionId, source: "task-move" });
        }
      } catch (error) {
        // Best-effort reconcile — a partial missionStore (missing getSlice/getMilestone or the
        // reconcile probes) must not gate the completion advance below.
        schedulerLog.warn(`Task ${taskId} feature ${feature.id} mission reconcile skipped (${String(error)}); continuing to completion check`);
      }

      /*
      FNXC:WorkflowLifecycleColumns 2026-07-30-20:40 (fleet — mission completion advance):
      "Did this task just COMPLETE?" resolved from the destination column's own trait.

      Keyed on `toColumn === "done"`, a renamed board never advanced mission execution: the feature
      status above was reconciled (that path already resolves traits), but the follow-on completion
      never fired, so the mission stalled with its roadmap showing the work finished. The two halves
      of one handler disagreed about whether the same move was a completion.

      Fail-soft to the legacy literal via `isCompleteColumnRole`'s documented no-metadata behaviour —
      an unresolvable workflow keeps today's behaviour rather than stalling the mission.
      */
      let completionFlags: ColumnRoleTraitFlags | undefined;
      try {
        const ir = await resolveWorkflowIrForTask(this.store, taskId);
        const column = (ir as WorkflowIrV2).columns?.find((candidate) => candidate.id === toColumn);
        if (column) completionFlags = resolveColumnFlags(column);
      } catch {
        // Unresolvable workflow: fall back to the legacy `done` literal below.
      }
      if (isCompleteColumnRole(completionFlags, toColumn)) {
        await this.handleMissionTaskCompletion(taskId, sliceIdBeforeUpdate);
      }
    } catch (err) {
      schedulerLog.error(`Error handling mission task move for ${taskId}:`, err);
    }
  }

  /**
   * Handle mission task completion.
   * When a task moves to "done", advance mission execution after the linked
   * feature status has already been reconciled by handleMissionTaskMove().
   * updateFeatureStatus cascades via recomputeSliceStatus — if all features
   * in the slice are done the slice status becomes "complete" automatically.
   *
   * If MissionAutopilot is configured, delegate slice advancement to it
   * (which tracks autopilot state and handles retries). Otherwise fall back
   * to the legacy onSliceComplete() path for non-autopilot missions.
   */
  private async handleMissionTaskCompletion(taskId: string, sliceId: string): Promise<void> {
    if (!this.options.missionStore) return;

    const missionStore = this.options.missionStore;

    try {
      const feature = await missionStore.getFeatureByTaskId(taskId);
      if (!feature) return;

      if (feature.sliceId !== sliceId) {
        schedulerLog.warn(
          `Task ${taskId} sliceId ${sliceId} does not match linked feature ${feature.id} sliceId ${feature.sliceId}; skipping mission completion update`,
        );
        return;
      }

      const sliceIdBeforeUpdate = feature.sliceId;

      // Trigger the mission execution loop to run validation
      // This is called regardless of whether the slice is complete - the loop
      // handles the validation cycle independently
      if (this.options.missionExecutionLoop) {
        if (!this.options.missionExecutionLoop.isRunning()) {
          schedulerLog.warn(
            `MissionExecutionLoop was not running during task completion for ${taskId}; starting loop before processing outcome`,
          );
          this.options.missionExecutionLoop.start();
        }

        void this.options.missionExecutionLoop.processTaskOutcome(taskId).catch((err) => {
          schedulerLog.error(`Error in missionExecutionLoop.processTaskOutcome for ${taskId}:`, err);
        });
      }

      // Check if the slice became complete after the feature update
      const slice = await missionStore.getSlice(sliceIdBeforeUpdate);
      if (slice && slice.status === "complete") {
        // If MissionAutopilot is available AND actively watching this mission,
        // delegate progression to it. The autopilot handles: watching missions,
        // autoAdvance guard, retry logic, and state tracking. The autopilot
        // will call back into scheduler.activateNextPendingSlice() when appropriate.
        //
        // If autopilot is not watching this mission (e.g., legacy missions with
        // autoAdvance=true but no autopilot instance, or autopilot unwatched),
        // fall back to onSliceComplete() which uses the compatibility rule.
        const autopilot = this.options.missionAutopilot;
        const milestone = await missionStore.getMilestone(slice.milestoneId);
        const missionId = milestone?.missionId;
        const isWatching = autopilot && missionId ? autopilot.isWatching(missionId) : false;

        if (autopilot && isWatching) {
          schedulerLog.log(`Slice ${slice.id} is complete — delegating to autopilot`);
          await autopilot.handleTaskCompletion(taskId);
        } else {
          // Fallback path: onSliceComplete uses autopilotEnabled/autoAdvance compat
          schedulerLog.log(`Slice ${slice.id} is complete — triggering auto-advance`);
          await this.onSliceComplete(slice);
        }
      }
    } catch (err) {
      schedulerLog.error(`Error handling mission task completion for ${taskId}:`, err);
    }
  }

  async onSliceComplete(slice: import("@fusion/core").Slice): Promise<void> {
    if (!this.options.missionStore) return;

    const missionStore = this.options.missionStore;

    try {
      const milestone = await missionStore.getMilestone(slice.milestoneId);
      if (!milestone) {
        schedulerLog.warn(`Milestone ${slice.milestoneId} not found for slice ${slice.id}`);
        return;
      }

      const mission = await missionStore.getMission(milestone.missionId);
      // Use autopilotEnabled as canonical, fall back to autoAdvance for backward compat
      const shouldAutoAdvance =
        mission?.autopilotEnabled === true || mission?.autoAdvance === true;
      if (!mission || mission.status !== "active" || !shouldAutoAdvance) {
        return;
      }

      const nextSlice = await this.activateNextPendingSlice(mission.id);
      if (nextSlice) {
        schedulerLog.log(`Auto-advanced: activated slice ${nextSlice.id} for mission ${mission.id}`);
      }
    } catch (err) {
      schedulerLog.error(`Error handling slice completion for ${slice.id}:`, err);
    }
  }

  /**
   * Activate the next pending slice in a mission.
   * Finds the first milestone with pending slices and activates
   * the first pending slice in that milestone.
   *
   * @param missionId - Mission ID
   * @returns The activated slice, or null if no pending slices
   */
  async activateNextPendingSlice(missionId: string): Promise<import("@fusion/core").Slice | null> {
    if (!this.options.missionStore) return null;

    const missionStore = this.options.missionStore;

    try {
      // The store atomically re-reads the hierarchy and claims the candidate.
      // A duplicate signal is an expected no-op, not a scheduler error.
      const activated = await missionStore.tryActivateNextPendingSlice(missionId);
      if (activated) {
        schedulerLog.log(`Activated slice ${activated.id} for mission ${missionId}`);
        return activated;
      }

      schedulerLog.log(`Mission ${missionId}: no serially eligible slice to activate`);
      return null;
    } catch (err) {
      schedulerLog.error(`Error activating next slice for mission ${missionId}:`, err);
      return null;
    }
  }

  /**
   * Reconcile feature status for all active missions on startup.
   *
   * This ensures that feature statuses are in sync with their linked task
   * columns for all missions, not just autopilot-enabled ones. The
   * reconciliation logic mirrors MissionAutopilot.reconcileMissionConsistency()
   * but runs unconditionally on startup.
   *
   * @returns The total number of fixes applied across all missions
   */
  async reconcileAllMissionFeatures(source: MissionReconcileSource = "self-healing"): Promise<number> {
    if (!this.options.missionStore) return 0;
    /*
    FNXC:MissionAutoReconcile 2026-08-11-02:39:
    Correction scans every non-archived mission and slice, but never activates or triages work.
    Those autonomy actions remain in their dedicated active-mission paths; this shared service only
    projects deterministic task ground truth into existing roadmap state.
    */
    const missionStore = this.options.missionStore;
    /*
    FNXC:MissionAutoReconcile 2026-08-11-03:10:
    Reconcile unique title matches before the active-only triage tier. Otherwise an unlinked
    feature with an already-existing delivery task is triaged into a duplicate before correction
    can restore its guarded task link.
    */
    const result = await reconcileMissionState({ taskStore: this.store, missionStore }, { source });
    const activationFixes = await this.reconcileActiveMissionAutomation(missionStore);
    return result.statusUpdates + result.badgeRepairs + result.terminalRepairs + activationFixes;
  }

  /*
  FNXC:MissionAutoReconcile 2026-08-11-02:39:
  Correction intentionally scans non-archived history, but this activation tier remains limited
  to active missions and active slices. It retains generated-fix recovery and triage without
  creating work while correcting an idle, blocked, or complete roadmap.
  */
  private async reconcileActiveMissionAutomation(missionStore: MissionStore | AsyncMissionStore): Promise<number> {
    let fixed = 0;
    try {
      const missions = (await missionStore.listMissions()).filter((mission) => mission.status === "active");
      for (const mission of missions) {
        const hierarchy = await missionStore.getMissionWithHierarchy(mission.id);
        if (!hierarchy) continue;
        for (const slice of hierarchy.milestones.flatMap((milestone) => milestone.slices).filter((slice) => slice.status === "active")) {
          try {
            const superseded = await missionStore.reconcileSupersededGeneratedFixFeatures(slice.id);
            fixed += superseded.supersededCount + (superseded.repairedCount ?? 0);
            if (superseded.supersededCount > 0) {
              const refreshed = await missionStore.getSlice(slice.id);
              if (refreshed?.status === "complete") { await this.onSliceComplete(refreshed); continue; }
            }
            const listFeatures = (missionStore as unknown as { listFeatures?: (sliceId: string) => Promise<MissionFeature[]> | MissionFeature[] }).listFeatures;
            /*
            FNXC:MissionAutoReconcile 2026-08-12-21:58:
            Mission-store methods use their receiver, so optional-capability probing must invoke listFeatures with missionStore.
            Per-slice containment logs a failed slice but lets remaining slices and missions reconcile in the same pass.
            */
            const features = listFeatures ? await listFeatures.call(missionStore, slice.id) : slice.features;
            const supersededFeatureIds = new Set(superseded.featureIds ?? []);
            const autoTriage = mission.autopilotEnabled === true || mission.autoAdvance === true;
            for (const feature of features) {
              /*
              FNXC:MissionAutoReconcile 2026-09-05-22:07:
              Per-pass IDs disappear when the idempotent supersede writer is called a second time.
              A terminal done state is the durable guard that prevents writer B re-blocking it (issue #3574).
              */
              if (supersededFeatureIds.has(feature.id) || feature.taskId || !autoTriage || feature.status === "blocked" || feature.status === "done") continue;
              if (feature.status !== "defined" && this.isGeneratedFixFeature(feature)) {
                schedulerLog.warn(`Parking stranded generated Fix feature ${feature.id} from ${feature.status}: not triageable without a defined state`);
                await missionStore.updateFeature(feature.id, { status: "blocked", loopState: "blocked", taskId: undefined });
                fixed++;
                continue;
              }
              if (feature.status !== "defined" && feature.status !== "triaged" && feature.status !== "in-progress") continue;
              const ready = feature.status === "defined" ? feature : await missionStore.updateFeature(feature.id, { status: "defined", loopState: "idle", taskId: undefined });
              if (ready !== feature) fixed++;
              const triaged = await missionStore.triageFeature(ready.id);
              fixed++;
              if (triaged.taskId) await this.emitStrandedFeatureTriageAudit(mission.id, slice.id, triaged.id, triaged.taskId);
            }
          } catch (error) {
            schedulerLog.error(`Error during active mission recovery reconciliation for slice ${slice.id}:`, error);
          }
        }
      }
    } catch (error) {
      schedulerLog.error("Error during active mission recovery reconciliation:", error);
    }
    return fixed;
  }

  private async emitStrandedFeatureTriageAudit(
    missionId: string,
    sliceId: string,
    featureId: string,
    taskId: string,
  ): Promise<void> {
    const auditor = createRunAuditor(this.store, {
      runId: generateSyntheticRunId("scheduler-mission-stranded-feature", featureId),
      agentId: "scheduler",
      taskId,
      phase: "mission-stranded-feature-reconcile",
    });

    try {
      await auditor.database({
        type: "mission:stranded-feature-triaged",
        target: featureId,
        metadata: {
          missionId,
          sliceId,
          featureId,
          taskId,
        },
      });
    } catch (error) {
      schedulerLog.warn(
        `Feature ${featureId} failed to emit stranded-feature triage audit: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private isGeneratedFixFeature(feature: Pick<MissionFeature, "generatedFromFeatureId" | "generatedFromRunId">): boolean {
    return Boolean(feature.generatedFromFeatureId || feature.generatedFromRunId);
  }
}
