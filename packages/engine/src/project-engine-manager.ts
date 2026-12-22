/**
 * ProjectEngineManager — uniform lifecycle management for all project engines.
 *
 * Every registered project gets an identical ProjectEngine. There is no
 * "primary" or "default" engine — each is created from CentralCore metadata
 * and started through the same code path.
 *
 * The manager is the single owner of all engines. It handles:
 *   - Eager startup of all registered projects via `startAll()`
 *   - Background reconciliation of newly registered projects via `startReconciliation()`
 *   - Lazy startup of newly-accessed projects via `ensureEngine()` and `onProjectAccessed()`
 *   - Deduplication of concurrent start requests for the same project
 *   - Graceful shutdown of all engines via `stopAll()`
 */

import { realpathSync } from "node:fs";
import { resolve as pathResolve } from "node:path";
/* FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268): the recording process names itself
   on the durable row so an operator can tell which host attempted the failed start. */
import { hostname as osHostname } from "node:os";
import {
  // FNXC:ChatStaleSweepPause 2026-12-10-22:16 (RUFU-510): the pause-time sweep consumes the ONE
  // shared core sweep module and the project-scoped ChatStore built from the engine's PG layer.
  ChatStore,
  sweepStaleInFlightChatGenerations,
  // FNXC:DelegationNodeIdentity 2026-12-10-01:16: boot-scope filter for remote nodes (see filterBootableProjects).
  resolveConfiguredNodeName,
  resolveLocalRegistryNodeId,
  // FNXC:FullEngineOwnership 2026-12-10-22:18 (RUFU-1412): the ONE ownership predicate shared by the
  // list-level filter and the ensureEngine chokepoint gate, so a skip line can never contradict a boot.
  isProjectOwnedElsewhere,
  // FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595): the refusal sentence is core-owned and pure, so this
  // manager and the CLI/route quote one copy. See the note at its definition in central/isolation-refusal.ts.
  ISOLATION_REFUSAL_REASON,
  CHILD_PROCESS_ISOLATION_MODE,
  IN_PROCESS_ISOLATION_MODE,
  buildIsolationRefusalMessage,
  needsHonorBoundIsolationRuntime,
  type CentralCore,
  // FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268): shared durable-record vocabulary.
  type EngineStartFailureInput,
  type EngineStartFailureStage,
  type TaskStore,
  type RegisteredProject,
  type MigrationProgressEvent,
  // FNXC:EngineStartDiagnostics 2026-12-18-16:55 (RUFU-1309): the observer shape the store boot
  // already emits; the engine consumes it, never restates it.
  type BootStage,
  // FNXC:EngineStartDiagnostics 2026-12-18-18:40 (RUFU-1309): credential material embedded in a
  // driver error must not ride the recorded failure message into the status payload.
  redactConnectionString,
} from "@fusion/core";
/*
FNXC:EngineStartDiagnostics 2026-12-18-16:55 (RUFU-1309):
The bounded per-attempt phase trail and the closed cause classifier. One module owns trail
shaping and sentence building so no lane grows its own wording for the same fact.
*/
import {
  classifyEngineStartFailure,
  createEngineStartTrace,
  describeEngineStartFailure,
  type EngineStartCause,
  type EngineStartTrace,
} from "./project/engine-start-trace.js";
import {
  DEFAULT_STARTUP_CAPACITY_PROBE_TIMEOUT_MS,
  probeStartupCapacity,
  type StartupCapacityBoundary,
} from "./project/startup-capacity-probe.js";
import { ProjectEngine } from "./project-engine.js";
import type { ProjectEngineOptions } from "./project-engine.js";
import type { ProjectRuntimeConfig } from "./project/project-runtime.js";
import {
  acquireEngineSingleton,
  EngineAlreadyRunningError,
  type EngineSingletonLock,
} from "./project/engine-singleton-lock.js";
import { runtimeLog } from "./logger.js";
import {
  emitBoundedRunAudit,
  type RunAuditSinkHost,
} from "./util/emit-bounded-run-audit.js";
import {
  preserveAllRemoteTunnelsForSupervisedRestart,
  shutdownAllRemoteTunnels,
} from "./remote-access/remote-tunnel-service.js";
import { shouldUseHybridExecutor, type HybridExecutorGateDecision } from "./concurrency/hybrid-executor-gate.js";

/**
 * Options shared across all engines created by the manager.
 * These are injected by the CLI layer (dashboard.ts / serve.ts).
 */
export interface EngineManagerOptions {
  /**
   * FNXC:StorageMigrationNotice 2026-07-12-00:00:
   * The manager carries the resolved CLI package version to each per-project engine so the one-time Postgres-migration inbox message is evaluated per project while remaining gated to the same released runtime version.
   */
  cliPackageVersion?: ProjectEngineOptions["cliPackageVersion"];
  getMergeStrategy?: ProjectEngineOptions["getMergeStrategy"];
  processPullRequestMerge?: ProjectEngineOptions["processPullRequestMerge"];
  createGroupPr?: ProjectEngineOptions["createGroupPr"];
  syncGroupPr?: ProjectEngineOptions["syncGroupPr"];
  prNodeGithubOps?: ProjectEngineOptions["prNodeGithubOps"];
  createPrNodeGithubOps?: ProjectEngineOptions["createPrNodeGithubOps"];
  prReconcileGithubOps?: ProjectEngineOptions["prReconcileGithubOps"];
  getTaskMergeBlocker?: ProjectEngineOptions["getTaskMergeBlocker"];
  onInsightRunProcessed?: ProjectEngineOptions["onInsightRunProcessed"];
  createMissionValidationEvidenceProvider?: ProjectEngineOptions["createMissionValidationEvidenceProvider"];
  /**
   * FNXC:SqliteFinalRemoval 2026-06-26-11:20: shared TaskStore from the central
   * backend boot so engines reuse one connection pool (no second embedded PG).
   *
   * FNXC:FasterStartup 2026-07-14-23:55:
   * Inject only for the project whose resolved working directory matches this
   * store's rootDir. Multi-project engines must factory-boot (or receive) their
   * own bound store — a cwd-partitioned TaskStore must never back a different
   * project root. Callers may still pass per-call overrides via ensureEngine.
   */
  externalTaskStore?: ProjectEngineOptions["externalTaskStore"];
  /*
  FNXC:EngineStartBounds 2026-12-22-02:25:
  Test/host tuning parity with HybridExecutorOptions. The effective probe bound is clamped to the
  manager's engine-start attempt bound, so an inner diagnostic wait can never outlive its attempt.
  */
  startupCapacityProbeTimeoutMs?: number;
  /** Forward first-boot SQLite migration progress to a fixed-port holding server. */
  onMigrationProgress?: (event: MigrationProgressEvent) => void;
}

/** Default interval for background reconciliation (30 seconds). */
export const DEFAULT_RECONCILIATION_INTERVAL_MS = 30_000;

/*
FNXC:EngineStartAttemptTruth 2026-11-07-13:20 (RUFU-496):
An engine start used to be tracked as a bare `Promise<ProjectEngine>` in `this.starting`, with no
owner, no age, and no stage. Two consequences made the dashboard lie:
1. A start that never SETTLES cleared nothing (the map is deleted only in `ensureEngine`'s catch and
   after a successful start), so `starting` stayed true forever with no error recorded anywhere.
2. `has()` answers true for a pending entry, and `reconcile()` builds its retry set with
   `activeProjects.filter((p) => !this.has(p.id))`, so that same stuck entry removed the project from
   reconciliation forever. The missing handle was therefore never repaired while agents kept running.

The attempt record below is what makes a stuck start nameable from outside: it carries the wall-clock
it began, the awaited boundary it is currently sitting at, the promise, and a token so a late settle
cannot clear or republish a successor attempt. `FUSION_ENGINE_START_TIMEOUT_MS` bounds the wait and
turns it into a terminal named failure.
*/

/*
FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
The stage union is DERIVED from the core-owned durable-record vocabulary rather than restated here,
so the in-memory record and the `central.project_engine_start_failure` row cannot drift into
disagreeing stage sets. The exported name `EngineStartStage` is unchanged.
*/
export type EngineStartStage = EngineStartFailureStage;

/** Synchronous view of an in-flight start attempt (no promise, safe to serialize). */
export interface EngineStartAttemptInfo {
  /** Wall-clock milliseconds since epoch when the attempt began. */
  startedAt: number;
  /** The awaited boundary the attempt is currently blocked on. */
  stage: EngineStartStage;
  /** Distinguishes this attempt from a later attempt for the same project. */
  token: number;
  /*
  FNXC:EngineStartDiagnostics 2026-12-18-17:40 (RUFU-1309):
  The last boot phase the attempt OBSERVED (terminal rows only), with its age at record time.
  Absent while no phase has completed yet - "in flight, nothing proven" stays distinct from
  "in flight, stuck at a named phase". Additive: existing readers keep working unchanged.
  */
  /** The last observed boot phase name, or absent when no phase has been observed. */
  phase?: string;
  /** Age (ms since attempt start) of that phase record. */
  phaseAgeMs?: number;
}

/** A recorded, operator-readable engine-start failure. */
export interface EngineStartFailureRecord {
  /** Wall-clock milliseconds since epoch when the failure was recorded. */
  at: number;
  /** The stage the attempt was blocked on when it failed. */
  stage: EngineStartStage;
  /** Error message (already stringified). */
  message: string;
  /** True when the failure was this manager's own bounded-wait deadline, not a rejection. */
  timedOut: boolean;
  /*
  FNXC:EngineStartDiagnostics 2026-12-18-17:40 (RUFU-1309):
  The closed cause this failure was classified as, plus only the evidence its own cause carries.
  A lock wait names the lock key; a store refusal names the phase; an unproven deadline names the
  last observed phase (or carries none). No raw error text is echoed into these fields.
  */
  /** The closed cause classification (RUFU-1309). Absent only on records written before it. */
  cause?: EngineStartCause;
  /** For cause=advisory-lock-wait: the advisory lock key the start waited on. */
  lockKey?: string;
  /** For cause=store-open-refused: the boot phase that refused to open the store. */
  phase?: string;
  /** Age (ms since attempt start) of the last observed phase at classification time. */
  phaseAgeMs?: number;
}

/**
 * Recorded when a project's LIVE capacity settings could not be read at startup and the manager
 * fell back to the registry snapshot. Kept distinct from {@link EngineStartFailureRecord} on
 * purpose: a degraded probe does not stop the engine, so recording it as a start failure would
 * put a working project into start backoff.
 */
export interface EngineCapacityProbeRecord {
  /** Wall-clock milliseconds since epoch when the probe last failed. */
  at: number;
  /** How many consecutive probes have failed without a successful one in between. */
  failures: number;
  /** Probe error message (already stringified). */
  message: string;
  /** What the manager used instead, so the capacity number on the board has a source. */
  fellBackTo: "registry-snapshot";
  /** The leg that refused or failed to settle, when the probe attempted a read. */
  boundary?: StartupCapacityBoundary;
  /** True only when the named leg exceeded its own bound; false for a refusal. */
  timedOut?: boolean;
}

/** Rejection raised when a start attempt exceeds {@link resolveEngineStartTimeoutMs}. */
export class EngineStartTimeoutError extends Error {
  /*
  FNXC:EngineStartDiagnostics 2026-12-18-17:40 (RUFU-1309):
  The message keeps its positional `(stuck at stage: X)` contract and APPENDS the phase evidence
  the attempt's trail produced (or states that none exists). Existing readers match the prefix
  by substring; the appended clause is what turns "600 s of silence" into a named observation.
  */
  constructor(projectId: string, stage: EngineStartStage, timeoutMs: number, evidence?: string) {
    super(
      `Engine start for project ${projectId} did not settle within ${timeoutMs}ms (stuck at stage: ${stage})` +
      (evidence ? ` - ${evidence}` : ""),
    );
    this.name = "EngineStartTimeoutError";
  }
}

/** Environment override key for the engine-start deadline. */
export const ENGINE_START_TIMEOUT_ENV = "FUSION_ENGINE_START_TIMEOUT_MS";
/** Default ceiling on a single engine-start attempt (10 minutes). */
export const DEFAULT_ENGINE_START_TIMEOUT_MS = 600_000;
/** Floor for the override, so a mistyped value cannot hot-restart engines forever. */
export const MIN_ENGINE_START_TIMEOUT_MS = 10_000;
/** Warn once at this much in-flight startup time, always before the ceiling. */
export const ENGINE_START_STALL_WARN_MS = 90_000;

/*
FNXC:EngineStartDiagnostics 2026-12-18-16:55 (RUFU-1309):
A per-phase budget for REPORTING only: a phase exceeding it is named on the warn line while it
runs. This cancels nothing, bounds nothing, and must never be read as a timeout - the only
start ceiling is resolveEngineStartTimeoutMs(). An 11-project boot multiplies every phase line,
which is why the healthy path stays at debug() and only refusals and slow phases reach warn().
*/
export const ENGINE_START_SLOW_PHASE_MS = 5_000;

/**
 * Resolve the engine-start deadline from the environment, floored at
 * {@link MIN_ENGINE_START_TIMEOUT_MS}. An unset or unparsable value keeps the default.
 */
export function resolveEngineStartTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[ENGINE_START_TIMEOUT_ENV];
  if (raw === undefined || raw.trim() === "") return DEFAULT_ENGINE_START_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_ENGINE_START_TIMEOUT_MS;
  return Math.max(MIN_ENGINE_START_TIMEOUT_MS, Math.floor(parsed));
}

/** Internal bookkeeping for one in-flight start attempt. */
interface StartAttemptRecord {
  projectId: string;
  startedAt: number;
  stage: EngineStartStage;
  token: number;
  /*
  FNXC:EngineStartDiagnostics 2026-12-18-16:55 (RUFU-1309):
  The bounded phase trail for THIS attempt, created with its token so a late event from an
  abandoned attempt can never append to a successor's trail. Per-attempt lifetime: freed with
  the attempt, never shared across attempts.
  */
  trace: EngineStartTrace;
  /** The bounded promise every caller (including dedup hits) awaits. */
  promise: Promise<ProjectEngine>;
  /** Set when the deadline fired: the underlying start must unwind instead of publishing. */
  abandoned: boolean;
  /** Timer handles, cleared on settle so a resolved start leaves nothing pending. */
  stallTimer: ReturnType<typeof setTimeout> | null;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * FNXC:RemoteAccess 2026-09-01-02:54:
 * Shutdown intent, threaded from the only place that knows it: the dashboard sets its exit code to
 * FUSION_RESTART_EXIT_CODE when a restart was REQUESTED. It is passed as an argument rather than read
 * from the environment on purpose — FUSION_RESTART_SUPERVISED is inherited by every child process, and
 * trusting it once already produced the "restart does nothing" bug (see hasLiveSupervisingParent).
 */
export interface StopAllOptions {
  /** True when this process is exiting for a supervisor that will relaunch it immediately. */
  supervisedRestart?: boolean;
}

/**
 * Warm one project's engine up on behalf of a host that merely HOSTS the manager.
 *
 * FNXC:EngineStatusTruth 2026-11-07-14:20 (RUFU-496):
 * The desktop and CLI hosts start engines so a freshly opened dashboard can execute tasks, but they are
 * not the process whose whole purpose is that engine. Two of them awaited `ensureEngine` inside the
 * blocking server-construction path, so a cold-start that threw killed server creation before
 * `listen()` - the dashboard never came up, and because the rejection also wiped the attempt tracking,
 * the card had no way to say why it was dead. That is the opposite failure of the lie this task fixes:
 * a truthfully-false `connected` is fine, but only if the reason is nameable.
 *
 * The contract this helper encodes for those hosts:
 * (a) the rejection reason lands on the manager's own failure record (via `ensureEngine`) AND on the
 *     host's log channel, so both the payload and the host's trace can name it;
 * (b) the attempt state is already terminal by the time this resolves (`starting:false`, reason
 *     `start-failed`), so no later status read can report "starting" forever;
 * (c) the warm-up re-arms itself by RETURNING undefined rather than throwing: the host still calls
 *     `listen()`, and {@link ProjectEngineManager.reconcile} re-admits the project under its capped
 *     backoff. A host that owns the engine (`fn serve`, `fn daemon`) deliberately does NOT use this -
 *     there a failed start is fatal by design.
 *
 * `ensureEngine` is called with exactly one argument; the call shape is a tested contract.
 */
export async function warmUpProjectEngine(
  manager: Pick<ProjectEngineManager, "ensureEngine">,
  projectId: string,
  options: { host: string; onWarning?: (message: string) => void },
): Promise<ProjectEngine | undefined> {
  try {
    return await manager.ensureEngine(projectId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.onWarning?.(`[${options.host}] Failed to warm project engine: ${message}`);
    return undefined;
  }
}

/**
 * Bound on the host-capability probe that gates the isolation refusal.
 *
 * FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595):
 * The probe decides whether one honest sentence gets said, so it must never become a new way for a boot to
 * stall. Two seconds is generous against what it actually does — read `FUSION_HYBRID_EXECUTOR`, then one
 * `listNodes()` on a central store this start has already read successfully several times over.
 */
export const ISOLATION_CAPABILITY_PROBE_TIMEOUT_MS = 2_000;

/**
 * Ask the SAME predicate every boot path asks before constructing a `HybridExecutor`, so the isolation
 * refusal can only ever claim what that predicate would refuse.
 *
 * FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P0:
 * `central.projects.isolation_mode = 'child-process'` describes what an operator ASKED for; it is not
 * evidence about what this process is able to run. Where the gate reports `enabled`, `HybridExecutor` does
 * construct a `ChildProcessRuntime` for that project, and a refusal emitted anyway would be a false
 * statement on the log plus a durable `project:isolation-mode-refused` row that makes the one queryable
 * evidence for this class indistinguishable between "not applied" and "applied". The gate is imported and
 * never modified: it stays the single authority on whether the executor starts. Every failure mode — a
 * rejected read, a probe that never settles — resolves to `enabled: false`, which is exactly how the gate
 * itself treats an unreadable node registry (`central-unavailable`), so an unanswered question costs a
 * conservative sentence rather than a return to the silence this card removed.
 */
export async function resolveIsolationHostCapability(
  centralCore: CentralCore,
  timeoutMs: number = ISOLATION_CAPABILITY_PROBE_TIMEOUT_MS,
): Promise<HybridExecutorGateDecision> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<HybridExecutorGateDecision>((resolve) => {
    timer = setTimeout(
      () => resolve({ enabled: false, reason: "capability-probe-timeout" }),
      timeoutMs,
    );
    // A probe timer must not be a reason for the process to stay alive.
    timer.unref?.();
  });
  try {
    return await Promise.race([shouldUseHybridExecutor(centralCore), deadline]);
  } catch {
    return { enabled: false, reason: "capability-probe-failed" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class ProjectEngineManager {
  private engines = new Map<string, ProjectEngine>();
  /**
   * FNXC:EngineStartAttemptTruth 2026-11-07-13:20 (RUFU-496):
   * Was `Map<string, Promise<ProjectEngine>>`. The value is now a full attempt record so an
   * in-flight start can answer "how long, and blocked on which stage". `has()`, `beginDrain()` and
   * the live-engine semantics are unchanged: a pending entry is still "the manager has an entry for
   * this project", which is precisely why the reconciliation predicate had to move off `has()`.
   */
  private starting = new Map<string, StartAttemptRecord>();
  private singletonLocks = new Map<string, EngineSingletonLock>();
  /**
   * FNXC:DashboardHealth 2026-06-21-03:30:
   * Engine availability must reflect machine-level truth, not only engines this
   * process owns. Projects whose engine is owned by ANOTHER fusion process on
   * this machine are tracked here, populated when `acquireEngineSingleton`
   * rejects with {@link EngineAlreadyRunningError} — that error is positive
   * proof an engine is live for the project, just not owned by us. We keep
   * retrying to start (so we take over if the other process dies), but the
   * dashboard must report the engine as available rather than showing a false
   * "engine not running" banner.
   */
  private externalEngines = new Set<string>();
  private stopped = false;

  /*
  FNXC:EngineStartAttemptTruth 2026-11-07-13:20 (RUFU-496):
  `lastStartFailures` and `startBackoff` are the two halves that stop a permanently blocked project
  from hiding. Without a recorded failure, an aged-out attempt left no trace an operator or the
  dashboard could read; without a backoff, re-admitting the project every 30-second reconciliation
  tick would hot-loop the very startup that is wedged. A successful start clears both.
  */
  private lastStartFailures = new Map<string, EngineStartFailureRecord>();
  private startBackoff = new Map<string, { failures: number; nextEligibleAt: number }>();
  /*
  FNXC:CapacityProbeAttribution 2026-11-28-07:01 (RUFU-1235):
  `resolveStartupConcurrency` used to open a project-scoped TaskStore, swallow ANY throw from it
  with an empty `catch`, and quietly answer with the registry snapshot. That read is the same boot
  path this card is fixing - it calls `createTaskStoreForBackend`, which takes the cluster-wide
  `fusion:sqlite-migration-state` lock - so on the measured boot (5 of 7 projects refused) every
  project's capacity silently came from a possibly-stale central record and nothing said so. A
  capacity number that cannot name its source is the invisible-half of the same defect, so the
  degradation is recorded per project and surfaced on `/api/engine/status`; it is deliberately NOT a
  start failure, because the engine still starts and backoff would punish a project for it.
  */
  private capacityProbeFailures = new Map<string, EngineCapacityProbeRecord>();
  private attemptToken = 0;
  private engineStartTimeoutMs = resolveEngineStartTimeoutMs();

  /*
  FNXC:CapacityModel 2026-07-28-20:10 (drop the cross-project cap):
  The shared cross-project semaphore, its mutable limit and the
  `concurrency:changed` subscription are DELETED. Capacity is two numbers per
  project; a machine-wide cap was a third limiter with its own separate authority
  (a central-DB singleton row), and reconciling it against the per-project gates is
  exactly the multi-limiter arbitration this simplification removes.
  */

  /** Reconciliation state for background project startup. */
  private reconciliationInterval: ReturnType<typeof setInterval> | null = null;
  private reconciliationStopped = false;

  constructor(
    private centralCore: CentralCore,
    private options: EngineManagerOptions = {},
  ) {
  }

  // ── Public accessors ──

  /** Get a running engine by projectId. Returns undefined if not started. */
  getEngine(projectId: string): ProjectEngine | undefined {
    return this.engines.get(projectId);
  }

  /* FNXC:ChatRestartAutoContinue 2026-09-17-21:05: dashboard-side late wiring for engines started after server boot; call `getAllEngines()` once to cover existing ones. */
  private engineStartedHook?: (engine: ProjectEngine) => void | Promise<void>;

  setEngineStartedHook(hook?: (engine: ProjectEngine) => void | Promise<void>): void {
    this.engineStartedHook = hook;
  }


  /** Get all running engines. */
  getAllEngines(): ReadonlyMap<string, ProjectEngine> {
    return this.engines;
  }

  /**
   * Whether an engine is running for any project on this machine — including
   * engines owned by another fusion process (detected via the singleton lock).
   * Drives the dashboard's "engine available" health so a UI-only launch
   * alongside an already-running engine does not show a false banner.
   *
   * FNXC:EngineAvailability 2026-11-12-16:14 (RUFU-938):
   * This answers the question only for a process that HAS a manager. `externalEngines` is filled
   * as a side effect of an `ensureEngine` call that hit `EngineAlreadyRunningError`, so a host that
   * never starts an engine (a `--no-engine` dashboard) has an empty set no matter how many engines
   * are live. Those hosts ask the lock directly through `probeEngineSingletonPresence` — see
   * `packages/dashboard/src/engine-presence.ts`.
   */
  hasRunningEngine(): boolean {
    return this.engines.size > 0 || this.externalEngines.size > 0;
  }

  /** Project ids whose engine is owned by another fusion process on this machine. */
  getExternalEngineIds(): ReadonlySet<string> {
    return this.externalEngines;
  }

  /** Get the TaskStore for a project from its engine. */
  getStore(projectId: string): TaskStore | undefined {
    return this.engines.get(projectId)?.getTaskStore();
  }

  /** Check if an engine is running or starting for this project. */
  has(projectId: string): boolean {
    return this.engines.has(projectId) || this.starting.has(projectId);
  }

  /*
  FNXC:EngineStartAttemptTruth 2026-11-07-13:20 (RUFU-496):
  `packages/dashboard/src/routes/context.ts` documents that "ProjectEngineManager exposes no
  synchronous engine-liveness/paused introspection", which is why /api/engine/status could only guess
  from `has() && !getEngine()`. These two accessors close that gap: they answer, without awaiting
  anything, "is a start in flight and how far did it get" and "what was the last recorded failure".
  They are deliberately synchronous and allocation-light because the dashboard polls this on a
  10-second timer.
  */

  /**
   * Synchronous view of an in-flight engine start, or `undefined` when no attempt is pending.
   * The returned object is a copy, so a caller cannot mutate the manager's bookkeeping.
   */
  getStartAttempt(projectId: string): EngineStartAttemptInfo | undefined {
    const record = this.starting.get(projectId);
    if (!record) return undefined;
    /*
    FNXC:EngineStartDiagnostics 2026-12-18-17:40 (RUFU-1309):
    The in-flight view also names the last phase the attempt observed, so a poll during a hang
    can say "stuck at stage X, last phase Y seen N ms ago" instead of only "starting". Absent
    while no terminal phase row exists - absence stays absence, never a fabricated phase.
    */
    const last = record.trace.lastObserved();
    return {
      startedAt: record.startedAt,
      stage: record.stage,
      token: record.token,
      ...(last ? { phase: last.phase, phaseAgeMs: last.ageMs } : {}),
    };
  }

  /** The last recorded engine-start failure for a project, or `undefined` if none was recorded. */
  getLastStartFailure(projectId: string): EngineStartFailureRecord | undefined {
    return this.lastStartFailures.get(projectId);
  }

  /**
   * How many start attempts have failed in a row for a project and when the next one may run.
   * RUFU-1235 additive: the backoff already decided this; exposing it is what lets a surface answer
   * "retried how many times, next when" instead of only "it failed once, at some point".
   */
  getStartBackoff(projectId: string): { failures: number; nextEligibleAt: number } | undefined {
    return this.startBackoff.get(projectId);
  }

  /**
   * The project's last degraded capacity read, or `undefined` when live settings were readable.
   * RUFU-1235 additive: see {@link capacityProbeFailures}.
   */
  getCapacityProbeFailure(projectId: string): EngineCapacityProbeRecord | undefined {
    return this.capacityProbeFailures.get(projectId);
  }

  /**
   * Whether reconciliation may attempt another start for a project that has failed before.
   * A project with no failure history is always eligible.
   */
  isStartEligibleAfterBackoff(projectId: string, now: number = Date.now()): boolean {
    const backoff = this.startBackoff.get(projectId);
    if (!backoff) return true;
    return now >= backoff.nextEligibleAt;
  }

  // ── Pause / Resume ────────────────────────────────────────────────────

  /**
   * Pause a project: update its status in CentralCore and stop its engine.
   * This prevents the reconciliation loop from restarting the engine.
   */
  async pauseProject(projectId: string): Promise<void> {
    if (this.stopped) throw new Error("ProjectEngineManager is stopped");

    runtimeLog.log(`Pausing project ${projectId}`);

    // Update CentralCore status
    await this.centralCore.updateProject(projectId, { status: "paused" });
    await this.centralCore.updateProjectHealth(projectId, { status: "paused" });

    // Stop the engine if running
    const engine = this.engines.get(projectId);
    if (engine) {
      /*
      FNXC:ChatStaleSweepPause 2026-12-10-22:16 (RUFU-510):
      Pause is the last moment this project's engine-owned ChatStore is reachable, so the stale
      in-flight generation sweep (RUFU-144's 30-minute floor, shared core body) runs here before
      `engine.stop()`. After a pause no SelfHealingManager pass exists for the project, so any
      over-floor flag left behind would only be cleared by a later host opening the store - this
      pass clears it at the pause boundary itself. Best-effort by contract: a sweep failure is
      logged and never fails the pause, and NO auto-continue is wired (running an AI continuation
      on a project being paused contradicts pause semantics). Audit attribution is this caller's
      (agentId "project-engine-manager"); the shared module emits nothing itself.
      */
      await this.sweepStaleInFlightChatGenerationsOnPause(projectId, engine);
      await engine.stop();
      this.engines.delete(projectId);
      runtimeLog.log(`Stopped engine for paused project ${projectId}`);
    }

    // Remove from starting set to prevent a stalled start from completing
    this.abandonAttempt(projectId);

    /*
    FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
    Pause clears the durable start-failure record: an operator's intentional stop is not an outage,
    and the board arm that never reads the engine registry (dashboard --no-engine) would otherwise
    keep paging the operator about a project they deliberately paused. Best-effort, never throws.
    */
    this.clearStartFailureDurable(projectId);

    await this.releaseSingleton(projectId);
  }

  /**
   * FNXC:ChatStaleSweepPause 2026-12-10-22:16 (RUFU-510):
   * Best-effort stale in-flight chat generation sweep at the pause boundary. Runs over a
   * `ChatStore` built from the engine's TaskStore PG layer (every clear flows through the
   * project-scoped store, RLS partition intact); NO `onMaterialized` callback is passed, so the
   * engine lane stays the only auto-continue authority. A throwing store, a missing layer, or a
   * failed audit emit are logged through `runtimeLog` and never propagate: the pause's CentralCore
   * writes and `releaseSingleton` order must not depend on the sweep.
   */
  private async sweepStaleInFlightChatGenerationsOnPause(
    projectId: string,
    engine: ProjectEngine,
  ): Promise<void> {
    try {
      const store = engine.getTaskStore();
      const asyncLayer = store?.asyncLayer;
      if (!asyncLayer) {
        // Chat persistence is PostgreSQL-only; a store without a layer has nothing to sweep.
        return;
      }
      const chatStore = new ChatStore(asyncLayer);
      const sweep = await sweepStaleInFlightChatGenerations({
        chatStore,
        log: {
          warn: (message) => runtimeLog.warn(`[chat-in-flight-pause] ${projectId}: ${message}`),
          debug: (message) => runtimeLog.log(`[chat-in-flight-pause] ${projectId}: ${message}`),
        },
      });
      const clearedSessionIds = sweep.clearedSessionIds;
      if (clearedSessionIds.length > 0) {
        /* Count-only metadata, same keys as the engine and store-open emitters: materializedCount
           (interrupted rows materialized) may legitimately be lower than count. */
        await emitBoundedRunAudit(store, {
          agentId: "project-engine-manager",
          runId: "chat-in-flight-generation-reconcile",
          domain: "database",
          mutationType: "chat:stale-in-flight-generation-cleared",
          target: "chat-sessions",
          metadata: {
            count: clearedSessionIds.length,
            sessionIds: clearedSessionIds.slice(0, 20),
            outcome: "cleared",
            materializedCount: sweep.materializedCount,
          },
        }, { log: runtimeLog });
        runtimeLog.log(
          `Paused project ${projectId}: cleared ${clearedSessionIds.length} stale in-flight chat generation flag(s) ` +
          `(${sweep.materializedCount} materialized)`,
        );
        return;
      }
      if (sweep.candidateCount > 0) {
        await emitBoundedRunAudit(store, {
          agentId: "project-engine-manager",
          runId: "chat-in-flight-generation-reconcile",
          domain: "database",
          mutationType: "chat:stale-in-flight-generation-no-action",
          target: "chat-sessions",
          metadata: { count: 0, outcome: "no-action" },
        }, { log: runtimeLog });
      }
    } catch (error) {
      runtimeLog.warn(
        `Chat in-flight generation sweep failed while pausing project ${projectId}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Resume a paused project: update its status in CentralCore and start its engine.
   */
  async resumeProject(projectId: string): Promise<void> {
    if (this.stopped) throw new Error("ProjectEngineManager is stopped");

    runtimeLog.log(`Resuming project ${projectId}`);

    // Update CentralCore status
    await this.centralCore.updateProject(projectId, { status: "active" });
    await this.centralCore.updateProjectHealth(projectId, { status: "active" });

    // Start the engine
    await this.ensureEngine(projectId);
  }

  // ── Lifecycle ──

  /**
   * Ensure an engine is running for the given project.
   * If already started, returns immediately. If starting, deduplicates.
   * If not started, creates and starts a new engine from CentralCore metadata.
   */
  async ensureEngine(
    projectId: string,
    overrides?: Partial<ProjectEngineOptions>,
  ): Promise<ProjectEngine> {
    if (this.stopped) throw new Error("ProjectEngineManager is stopped");

    // Check if the project is paused before starting
    const project = await this.centralCore.getProject(projectId);
    if (project && (project.status as string) === "paused") {
      throw new Error(`Project ${projectId} is paused`);
    }

    const existing = this.engines.get(projectId);
    if (existing) return existing;

    /*
    FNXC:FullEngineOwnership 2026-12-10-22:18 (RUFU-1412):
    The ownership gate at the CHOKEPOINT, not only at the list-level filter. Measured live
    2026-12-10T22:14Z: the filter logged its skip line for proj_9326d74a133b421a and the runtime
    for that project started in the same second, because serve's primary-engine resolution and
    the lazy onProjectAccessed path call ensureEngine directly. Every boot path converges here,
    so this is the one door that cannot be bypassed. Central/master branch only (the predicate
    itself returns false on a remote node); a broken registry read fails safe to booting, the
    same contract as the filter. Callers that catch rejections (onProjectAccessed, serve's
    selection arms, resumeProject) turn the refusal into a warn-and-fall-through, never a crash.
    */
    if (project?.nodeId) {
      let ownedElsewhere = false;
      try {
        const nodes = await this.centralCore.listNodes();
        const ownNodeId = resolveLocalRegistryNodeId(nodes, resolveConfiguredNodeName());
        const ownNode = nodes.find((n) => n.id === ownNodeId);
        ownedElsewhere = isProjectOwnedElsewhere({
          projectNodeId: project.nodeId,
          registeredNodes: nodes,
          ownNodeId,
          ownNode,
        });
      } catch {
        // Fail-safe: a broken registry read must never refuse a boot (filter contract, mirrored).
      }
      if (ownedElsewhere) {
        const message = `Project ${projectId} is assigned to another registered node (${project.nodeId}); refusing to boot it on the central engine - the owning node's engine serves it`;
        runtimeLog.warn(message);
        throw new Error(message);
      }
    }

    // Deduplicate concurrent start requests
    const pending = this.starting.get(projectId);
    if (pending) return pending.promise;

    /*
    FNXC:EngineStartAttemptTruth 2026-11-07-13:20 (RUFU-496):
    The attempt record is created BEFORE `createAndStart` is invoked so the very first await is
    already attributable. `record.promise` is the BOUNDED promise: every caller, including a dedup
    hit that arrives later, awaits the same deadline-bounded promise rather than the raw startup.
    Handing dedup callers the raw promise is what made a wedged start able to hang N callers forever.
    */
    const token = ++this.attemptToken;
    const startedAt = Date.now();
    const record: StartAttemptRecord = {
      projectId,
      startedAt,
      stage: "registry-read",
      token,
      trace: createEngineStartTrace({ token, startedAt }),
      promise: Promise.resolve(undefined as unknown as ProjectEngine),
      abandoned: false,
      stallTimer: null,
      deadlineTimer: null,
    };
    const created = this.createAndStart(projectId, record, overrides);
    record.promise = this.boundToDeadline(projectId, record, created);
    this.starting.set(projectId, record);
    return record.promise;
  }

  /**
   * Race a start attempt against the configured deadline and arm the mid-flight stall warning.
   *
   * FNXC:EngineStartAttemptTruth 2026-11-07-13:20 (RUFU-496):
   * The deadline does more than abandon the wait. It marks the attempt `abandoned`, which is the
   * signal `createAndStart` checks at every later boundary so a late success unwinds (stopping any
   * engine it built and releasing the singleton) instead of publishing an engine nobody is waiting
   * for. Clearing the pending entry here is what returns the project to reconciliation eligibility;
   * a plain `Promise.race` would have left the entry in place and kept the starvation intact.
   */
  private boundToDeadline(
    projectId: string,
    record: StartAttemptRecord,
    created: Promise<ProjectEngine>,
  ): Promise<ProjectEngine> {
    const timeoutMs = this.engineStartTimeoutMs;
    const stallWarnMs = Math.min(ENGINE_START_STALL_WARN_MS, Math.max(1, timeoutMs - 1));

    return new Promise<ProjectEngine>((resolve, reject) => {
      let settled = false;

      record.stallTimer = setTimeout(() => {
        record.stallTimer = null;
        if (settled) return;
        /*
        FNXC:EngineStartDiagnostics 2026-12-18-17:45 (RUFU-1309):
        The stall warning now names the last phase the trail observed, so a 90 s wait says where
        the process got to instead of only how long it has been waiting.
        */
        const evidence = this.describeDeadlineEvidence(record);
        runtimeLog.warn(
          `Engine start for project ${projectId} is still in flight after ${Date.now() - record.startedAt}ms (stage: ${record.stage})` +
          (evidence ? ` - ${evidence}` : ""),
        );
      }, stallWarnMs);
      record.stallTimer.unref?.();

      record.deadlineTimer = setTimeout(() => {
        record.deadlineTimer = null;
        if (settled) return;
        settled = true;
        record.abandoned = true;
        // Only clear if the entry is still OURS - a successor may already own the slot.
        if (this.starting.get(projectId)?.token === record.token) {
          this.starting.delete(projectId);
        }
        /*
        FNXC:EngineStartDiagnostics 2026-12-18-17:45 (RUFU-1309):
        One deadline error instance carries the trail evidence into BOTH the failure record and
        the rejection, so the recorded message and the thrown message cannot disagree.
        */
        const evidence = this.describeDeadlineEvidence(record);
        const timeoutError = new EngineStartTimeoutError(projectId, record.stage, timeoutMs, evidence);
        this.recordStartFailure(projectId, record, timeoutError, true);
        runtimeLog.warn(
          `Engine start for project ${projectId} timed out after ${timeoutMs}ms at stage ${record.stage}` +
          (evidence ? ` - ${evidence}` : ""),
        );
        reject(timeoutError);
      }, timeoutMs);
      record.deadlineTimer.unref?.();

      created.then(
        (engine) => {
          if (settled) return;
          settled = true;
          this.clearAttemptTimers(record);
          if (this.starting.get(projectId)?.token === record.token) {
            this.starting.delete(projectId);
          }
          // A start that got there on its own proves the project is healthy again.
          this.startBackoff.delete(projectId);
          this.lastStartFailures.delete(projectId);
          /*
          FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
          The first successful start also clears the DURABLE record, because the board process reads
          that row and a stale failure would keep a recovered project reporting an outage forever.
          Best-effort: a clearing failure never blocks the resolved start it merely annotates.
          */
          this.clearStartFailureDurable(projectId);
          resolve(engine);
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          this.clearAttemptTimers(record);
          if (this.starting.get(projectId)?.token === record.token) {
            this.starting.delete(projectId);
          }
          // An engine owned by another process is positive proof of liveness, not a failure:
          // recording it would let the payload report a real outage reason for a working project.
          if (!(err instanceof EngineAlreadyRunningError)) {
            this.recordStartFailure(projectId, record, err, false);
          }
          reject(err);
        },
      );
    });
  }

  private clearAttemptTimers(record: StartAttemptRecord): void {
    if (record.stallTimer !== null) {
      clearTimeout(record.stallTimer);
      record.stallTimer = null;
    }
    if (record.deadlineTimer !== null) {
      clearTimeout(record.deadlineTimer);
      record.deadlineTimer = null;
    }
  }

  /*
  FNXC:EngineStartDiagnostics 2026-12-18-17:45 (RUFU-1309):
  The evidence clause every deadline path appends: the last phase the attempt's trail actually
  observed, or an explicit statement that none exists. Built through the closed classifier, so a
  deadline can never claim a store refusal the process did not observe.
  */
  private describeDeadlineEvidence(attempt: StartAttemptRecord): string {
    const classified = classifyEngineStartFailure({
      trace: attempt.trace,
      timedOut: true,
      stage: attempt.stage,
    });
    if (classified.cause !== "unproven-deadline") return "";
    return classified.lastPhase !== null
      ? `last observed phase "${classified.lastPhase}" (outcome: ${classified.lastPhaseOutcome}, ` +
        `age ${Math.max(0, Math.round(classified.lastPhaseAgeMs ?? 0))}ms)`
      : "no phase evidence was produced before the deadline";
  }

  /**
   * Record why the last start did not succeed, and arm the reconciliation backoff.
   * `EngineAlreadyRunningError` never reaches here - see {@link boundToDeadline}.
   */
  private recordStartFailure(
    projectId: string,
    record: StartAttemptRecord,
    error: unknown,
    timedOut: boolean,
  ): void {
    /*
    FNXC:EngineStartDiagnostics 2026-12-18-18:40 (RUFU-1309):
    The recorded message is the error's own text, redacted: a driver error can embed the full
    connection string, and this message rides the status payload (`lastStartFailure.message`).
    redactConnectionString is reused, never reimplemented.
    */
    const message = redactConnectionString(
      error instanceof Error ? error.message : String(error),
    );
    /*
    FNXC:EngineStartDiagnostics 2026-12-18-17:45 (RUFU-1309):
    Every recorded failure is classified once, here: the closed cause plus its own evidence ride
    the record, and the classified sentence is logged so the engine log, the failure record, and
    the status payload carry the SAME wording for the same fact. The sentence is built from the
    closed cause alone - no raw error text is echoed into it.
    */
    const classified = classifyEngineStartFailure({
      error,
      trace: record.trace,
      timedOut,
      stage: record.stage,
    });
    const classifiedRecord: EngineStartFailureRecord = {
      at: Date.now(),
      stage: record.stage,
      message,
      timedOut,
    };
    classifiedRecord.cause = classified.cause;
    if (classified.cause === "advisory-lock-wait") {
      classifiedRecord.lockKey = classified.lockKey;
    } else if (classified.cause === "store-open-refused") {
      classifiedRecord.phase = classified.phase;
    } else if (classified.cause === "unproven-deadline" && classified.lastPhase !== null) {
      classifiedRecord.phase = classified.lastPhase;
      classifiedRecord.phaseAgeMs = classified.lastPhaseAgeMs ?? undefined;
    }
    this.lastStartFailures.set(projectId, classifiedRecord);
    runtimeLog.warn(describeEngineStartFailure({
      failure: classified,
      projectId,
      ageMs: Date.now() - record.startedAt,
    }));
    const prior = this.startBackoff.get(projectId);
    const failures = (prior?.failures ?? 0) + 1;
    this.startBackoff.set(projectId, {
      failures,
      nextEligibleAt: Date.now() + this.startBackoffDelayMs(failures),
    });
    /*
    FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
    Mirror the in-memory record into the durable per-project row so the board process - which runs
    as a separate `fn dashboard --no-engine` host and cannot read this process's memory - can see
    the failure. `EngineAlreadyRunningError` never reaches here (the guard above records nothing),
    so a live engine owned by another process can never be recorded as an outage. The write is a
    void side effect: it cannot alter, delay, or reject the start path it reports.
    */
    this.persistStartFailureDurable(projectId, {
      stage: record.stage,
      message,
      timedOut,
      failureCount: failures,
      host: osHostname(),
      pid: process.pid,
    });
  }

  /**
   * FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
   * Fire-and-forget durable write of a start failure. `recordEngineStartFailure` is best-effort by
   * contract (resolves false, never throws), and the extra catch absorbs even a rejecting seam so
   * the carrier can never become a lifecycle dependency of the failing start path.
   */
  private persistStartFailureDurable(
    projectId: string,
    input: EngineStartFailureInput,
  ): void {
    void Promise.resolve()
      .then(() => this.centralCore.recordEngineStartFailure(projectId, input))
      .catch(() => {});
  }

  /**
   * FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
   * Fire-and-forget durable clear of a start failure (first successful start, or an intentional
   * pause). An intentional stop must not read as an outage on the board arm that never reads the
   * engine registry; the clear is best-effort and never throws into its caller.
   */
  private clearStartFailureDurable(projectId: string): void {
    void Promise.resolve()
      .then(() => this.centralCore.clearEngineStartFailure(projectId))
      .catch(() => {});
  }

  /** Capped exponential backoff: one reconciliation interval, doubling, capped at 15 minutes. */
  private startBackoffDelayMs(failures: number): number {
    const base = DEFAULT_RECONCILIATION_INTERVAL_MS;
    const capped = Math.min(15 * 60_000, base * 2 ** Math.min(failures - 1, 20));
    return capped;
  }

  /**
   * Stop tracking an in-flight attempt without publishing its result (used by pause).
   * Token-guarded so a pause racing a successor attempt cannot clear the successor.
   */
  private abandonAttempt(projectId: string): void {
    const record = this.starting.get(projectId);
    if (!record) return;
    record.abandoned = true;
    this.clearAttemptTimers(record);
    this.starting.delete(projectId);
  }

  /**
   * FNXC:ServeFallbackOwnership 2026-12-10-23:17:
   * `filterBootableProjects` is private, and `fn serve` chose its fallback project from the RAW
   * registry list (`projects[0]`). The selection and the boot guard therefore asked two different
   * questions: serve could pick a project this node is forbidden to boot, and `ensureEngine` then
   * refused it, so one foreign-owned project zeroed the whole selection. Measured 2026-12-10 on
   * production: RunFusion (`central.projects.node_id = node_4af60b18b5d4458c`, a second `fn serve`
   * on :4042) was both the cwd project and `projects[0]`, both serve arms fell through, and the
   * host exited 1 into `start-limit-hit` while production was down.
   *
   * This exposes the manager's OWN predicate instead of restating it in the caller, so selection
   * and guard cannot drift: whatever `ensureEngine` would refuse, this list never offers. The
   * fail-safe semantics stay the manager's — an orphan assignment still boots, and a broken
   * registry read keeps boot-everything (never idle a master).
   */
  async listBootableProjects(projects: RegisteredProject[]): Promise<RegisteredProject[]> {
    return this.filterBootableProjects(projects);
  }

  /**
   * FNXC:DelegationNodeIdentity 2026-12-10-01:16:
   * A node whose OWN registry row is type="remote" owns engines only for the projects it has a
   * path mapping for. On a shared database every machine sees every registered project, and
   * booting engines for all of them measured as a 27-project storm on the workhorse flip
   * (2026-12-10): unmapped projects fail working-directory resolution (or worse, each opens a
   * pool against the shared postgres - CONNECTION_ENDED under saturation), and serve's then
   * unguarded fallback selection killed the process into a crash loop. The central (unnamed ->
   * type="local" row) keeps the pre-fix behavior of booting every registered project exactly;
   * unresolvable identity and broken reads keep it too (fail-safe: never idle a master).
   *
   * FNXC:FullEngineOwnership 2026-12-10-21:50 (RUFU-1412):
   * Two-mode topology, second half. Ownership is the single-valued central.projects.node_id
   * assignment, so:
   * - A FULL remote node (one or more projects assigned to it) boots its ASSIGNED projects only.
   *   Mappings never widen this set in this mode: a mapped-but-unassigned project would be
   *   double-owned, because the central only skips ASSIGNED projects - exactly the sharing the
   *   operator's invariant forbids ("medzi full engine nesmie dojst k zdielaniu projektov").
   * - A SLAVE remote node (zero assignments) keeps the mapped-projects boot filter byte for byte
   *   (the workhorse behavior: it needs a local working directory to execute routed tasks).
   * - The central/master branch now skips projects assigned to ANOTHER REGISTERED node: that
   *   project belongs to the assigned node's full engine, and booting it here is double ownership
   *   (the per-project singleton lock would only paper over it with a retry loop). An assignment
   *   pointing at an unregistered node id is an orphan and fails safe: the project still boots
   *   here, because an orphan assignment must never idle a project. A broken registry read keeps
   *   the pre-existing boot-everything behavior.
   */
  private async filterBootableProjects(projects: RegisteredProject[]): Promise<RegisteredProject[]> {
    try {
      const nodes = await this.centralCore.listNodes();
      const ownNodeId = resolveLocalRegistryNodeId(nodes, resolveConfiguredNodeName());
      const ownNode = nodes.find((n) => n.id === ownNodeId);
      if (!ownNode || ownNode.type !== "remote") {
        // Central/master: never boot a project owned (assigned) by another registered node.
        const isOwnedElsewhere = (p: RegisteredProject): boolean =>
          isProjectOwnedElsewhere({
            projectNodeId: p.nodeId,
            registeredNodes: nodes,
            ownNodeId,
            ownNode,
          });
        const ownedElsewhere = projects.filter(isOwnedElsewhere);
        if (ownedElsewhere.length > 0) {
          runtimeLog.log(
            `Engine skipping ${ownedElsewhere.length} project(s) assigned to another registered node: ${ownedElsewhere.map((p) => p.id).join(", ")}`,
          );
        }
        return projects.filter((p) => !isOwnedElsewhere(p));
      }
      const assignedIds = new Set(
        projects.filter((p) => p.nodeId === ownNodeId).map((p) => p.id),
      );
      if (assignedIds.size > 0) {
        // FULL mode: assigned projects only. Mappings never widen this set (double-ownership guard).
        const skipped = projects.filter((p) => !assignedIds.has(p.id));
        if (skipped.length > 0) {
          runtimeLog.log(
            `Node "${ownNode.name}" (remote, full): booting ${assignedIds.size} assigned project(s); skipping ${skipped.length} not assigned to this node`,
          );
        }
        return projects.filter((p) => assignedIds.has(p.id));
      }
      // SLAVE mode: the pre-existing mapped-projects filter, byte for byte.
      const mappings = await this.centralCore.listProjectNodePathMappings({ nodeId: ownNodeId });
      const mapped = new Set(mappings.map((m) => m.projectId));
      const skipped = projects.filter((p) => !mapped.has(p.id));
      if (skipped.length > 0) {
        runtimeLog.log(
          `Node "${ownNode.name}" (remote, slave): booting ${projects.length - skipped.length} mapped project(s); skipping ${skipped.length} without a path mapping on this node`,
        );
      }
      return projects.filter((p) => mapped.has(p.id));
    } catch (error) {
      // Fail-safe: a broken identity/mapping read must never idle a node - boot everything (old behavior).
      const message = error instanceof Error ? error.message : String(error);
      runtimeLog.warn(`filterBootableProjects failed, booting all registered projects: ${message}`);
      return projects;
    }
  }

  /**
   * Start engines for all registered projects.
   * Failures for individual projects are logged but don't stop others.
   */
  async startAll(): Promise<void> {
    const allProjects = await this.centralCore.listProjects();
    const projects = await this.filterBootableProjects(allProjects);
    if (projects.length === 0) return;

    runtimeLog.log(`Starting engines for ${projects.length} registered project(s)`);

    const results = await Promise.allSettled(
      projects.map((p) => this.ensureEngine(p.id)),
    );

    let started = 0;
    let failed = 0;
    for (const result of results) {
      if (result.status === "fulfilled") {
        started++;
      } else if (result.reason instanceof EngineAlreadyRunningError) {
        // Engine owned by another process — expected, already logged once.
        continue;
      } else {
        failed++;
        runtimeLog.warn(`Engine start failed: ${result.reason}`);
      }
    }

    runtimeLog.log(`Engine startup complete: ${started} started, ${failed} failed`);
  }

  /** Close admission on every engine and stop reconciliation without tearing engines down. */
  beginDrain(): void {
    this.stopped = true;
    this.reconciliationStopped = true;

    // Stop reconciliation interval
    if (this.reconciliationInterval !== null) {
      clearInterval(this.reconciliationInterval);
      this.reconciliationInterval = null;
    }

    for (const engine of this.engines.values()) {
      try {
        engine.beginDrain?.();
      } catch (error) {
        runtimeLog.warn(
          `Engine drain error: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    for (const attempt of this.starting.values()) {
      void attempt.promise.then((engine) => engine.beginDrain?.()).catch(() => undefined);
    }
  }

  /** Gracefully stop all engines and reconciliation. */
  async stopAll(options: StopAllOptions = {}): Promise<void> {
    this.beginDrain();

    /*
    FNXC:PostgresResourceLifecycle 2026-07-14-18:42:
    Project runtimes own the PostgreSQL pools CentralCore may have adopted. Persist mesh-offline state before stopping any engine so runtime backend shutdown cannot race the final central write against a closed pool.
    */
    try {
      this.centralCore.stopDiscovery();
      await this.centralCore.markLocalNodeOffline();
    } catch (error) {
      runtimeLog.warn(`Failed to persist local node offline before engine shutdown: ${error instanceof Error ? error.message : String(error)}`);
    }

    /*
    FNXC:RemoteAccess 2026-08-31-07:08:
    Remote tunnels are process-lifetime, not engine-lifetime (see remote-tunnel-service.ts), so THIS
    is the only path that stops them — `engine.stop()` no longer does, which is what lets "Stop
    engine"/"Restart engine" leave the operator's public URL alive. Run it before engine.stop() while
    each TaskStore is still open, so the "was running on shutdown" marker persists and restore-on-start
    can bring the tunnel back.
    */
    /*
    FNXC:RemoteAccess 2026-09-01-02:54:
    A SUPERVISED RESTART IS NOT A SHUTDOWN. `supervisedRestart` is set when the dashboard is exiting with
    FUSION_RESTART_EXIT_CODE for a supervisor that will relaunch it seconds later (Command Center
    "Restart", and "Update from source", which ends in the same exit). Killing the tunnel there took the
    operator's public URL down on every routine restart — observed twice, container healthy, URL dead.
    Only a genuine process/container exit stops it.
    */
    const supervisedRestart = options.supervisedRestart === true;
    const tunnelShutdowns = Array.from(this.engines.entries()).map(
      async ([id, engine]) => {
        try {
          await engine.shutdownRemoteTunnelForProcessExit({ supervisedRestart });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          runtimeLog.warn(`Engine ${id} remote tunnel ${supervisedRestart ? "handover" : "shutdown"} error: ${message}`);
        }
      },
    );
    await Promise.all(tunnelShutdowns);
    // Sweep any tunnel whose engine is already gone (e.g. a paused project) so no child process
    // outlives this one publishing a port nothing serves — or, across a supervised restart, so it is
    // released rather than killed.
    const sweep = supervisedRestart
      ? preserveAllRemoteTunnelsForSupervisedRestart()
      : shutdownAllRemoteTunnels();
    await sweep.catch((err) => {
      runtimeLog.warn(`Remote tunnel sweep error: ${err instanceof Error ? err.message : String(err)}`);
    });

    const stops = Array.from(this.engines.entries()).map(
      async ([id, engine]) => {
        try {
          await engine.stop();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          runtimeLog.warn(`Engine ${id} stop error: ${message}`);
        }
      },
    );
    await Promise.all(stops);
    this.engines.clear();
    for (const attempt of this.starting.values()) {
      this.clearAttemptTimers(attempt);
    }
    this.starting.clear();
    this.externalEngines.clear();
    this.startBackoff.clear();

    // Release all singleton locks so another fusion process can take over.
    const releases = Array.from(this.singletonLocks.values()).map((lock) =>
      lock.release().catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        runtimeLog.warn(`Singleton lock release error: ${message}`);
      }),
    );
    await Promise.all(releases);
    this.singletonLocks.clear();
  }

  private async releaseSingleton(projectId: string): Promise<void> {
    const lock = this.singletonLocks.get(projectId);
    if (!lock) return;
    this.singletonLocks.delete(projectId);
    try {
      await lock.release();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      runtimeLog.warn(
        `Singleton lock release error for ${projectId}: ${message}`,
      );
    }
  }

  /**
   * Fire-and-forget engine start — suitable as a callback for
   * onProjectFirstAccessed in the server layer.
   */
  onProjectAccessed(projectId: string): void {
    if (this.has(projectId)) return;
    this.ensureEngine(projectId).catch((err) => {
      // Expected when another process owns the engine — already logged once.
      if (err instanceof EngineAlreadyRunningError) return;
      const message = err instanceof Error ? err.message : String(err);
      runtimeLog.warn(
        `Failed to start engine for project ${projectId}: ${message}`,
      );
    });
  }

  // ── Background Reconciliation ────────────────────────────────────────

  /**
   * Start background reconciliation to detect and start engines for
   * newly registered projects without requiring UI access.
   *
   * This runs on an interval, checking for projects that have been
   * registered but don't have running engines yet.
   *
   * Idempotent — safe to call multiple times. Reconciliation stops
   * when `stopReconciliation()` or `stopAll()` is called.
   *
   * @param intervalMs How often to check for new projects (default: 30 seconds)
   */
  startReconciliation(intervalMs: number = DEFAULT_RECONCILIATION_INTERVAL_MS): void {
    if (this.stopped || this.reconciliationStopped) return;
    if (this.reconciliationInterval !== null) return; // Already running

    runtimeLog.log(`Starting project engine reconciliation (interval: ${intervalMs}ms)`);

    // Run an immediate reconciliation tick, then schedule periodic checks
    this.reconcile().catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      runtimeLog.warn(`Reconciliation tick failed: ${message}`);
    });

    this.reconciliationInterval = setInterval(() => {
      if (this.reconciliationStopped) {
        this.stopReconciliation();
        return;
      }
      this.reconcile().catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        runtimeLog.warn(`Reconciliation tick failed: ${message}`);
      });
    }, intervalMs);

    // Prevent the interval from keeping the process alive
    this.reconciliationInterval.unref?.();
  }

  /**
   * Stop background reconciliation.
   * Idempotent — safe to call even if reconciliation is not running.
   */
  stopReconciliation(): void {
    this.reconciliationStopped = true;
    if (this.reconciliationInterval !== null) {
      clearInterval(this.reconciliationInterval);
      this.reconciliationInterval = null;
      runtimeLog.log("Stopped project engine reconciliation");
    }
  }

  /**
   * Check for registered projects that don't have engines and start them.
   * This is the core reconciliation logic used by both `startReconciliation`
   * and `startAll()`.
   */
  private async reconcile(): Promise<void> {
    if (this.stopped || this.reconciliationStopped) return;

    try {
      const projects = await this.centralCore.listProjects();
      if (projects.length === 0) return;

      // Filter out paused projects — they should not have engines started
      const activeProjects = projects.filter((p) => (p.status as string) !== "paused");
      // FNXC:DelegationNodeIdentity 2026-12-10-01:16: remote nodes boot only their mapped projects here too.
      const bootableProjects = await this.filterBootableProjects(activeProjects);

      // Find projects that have neither a live engine nor an attempt still in flight.
      /*
      FNXC:EngineStartAttemptTruth 2026-11-07-13:20 (RUFU-496):
      This predicate used to be `!this.has(p.id)`, and `has()` is true for a PENDING attempt. That
      made "a start was once attempted" equivalent to "an engine is running": a project whose first
      attempt never settled was filtered out of reconciliation forever and its missing handle was
      never repaired. The retry set is now keyed on the two facts that actually matter - no live
      handle and no attempt in flight - plus a capped backoff so a permanently blocked project cannot
      hot-loop the 30-second tick. An aged-out or failed attempt therefore makes the project eligible
      again, which is what closes the starvation rather than just relabelling it.
      */
      const now = Date.now();
      const missing = bootableProjects.filter(
        (p) => !this.engines.has(p.id) && !this.starting.has(p.id) && this.isStartEligibleAfterBackoff(p.id, now),
      );
      if (missing.length === 0) return;

      runtimeLog.log(
        `Reconciliation: found ${missing.length} project(s) without engines`,
      );

      // Start engines for missing projects (fire-and-forget)
      for (const project of missing) {
        if (this.stopped || this.reconciliationStopped) break;
        this.ensureEngine(project.id).catch((err) => {
          // An engine owned by another process is expected, not a failure —
          // createAndStart already logged it once and recorded it in
          // externalEngines. Swallow it here so reconciliation doesn't warn
          // every interval for the same externally-owned engine.
          if (err instanceof EngineAlreadyRunningError) return;
          const message = err instanceof Error ? err.message : String(err);
          runtimeLog.warn(
            `Failed to start engine for project ${project.id}: ${message}`,
          );
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      runtimeLog.warn(`Reconciliation failed: ${message}`);
    }
  }

  // ── Internal ──

  private async createAndStart(
    projectId: string,
    attempt: StartAttemptRecord,
    overrides?: Partial<ProjectEngineOptions>,
  ): Promise<ProjectEngine> {
    const project = await this.centralCore.getProject(projectId);
    if (!project) {
      throw new Error(`Project ${projectId} not found in CentralCore`);
    }

    // Prevent starting engines for paused projects
    if ((project.status as string) === "paused") {
      throw new Error(`Project ${projectId} is paused`);
    }

    const runtimeConfig = await this.buildRuntimeConfig(project, attempt);
    const engineOptions = this.buildEngineOptions(project, runtimeConfig.workingDirectory, overrides);

    /*
    FNXC:EngineStartAttemptTruth 2026-11-07-13:20 (RUFU-496):
    The deadline may have fired while we were still opening the project's TaskStore. Stopping here
    keeps an abandoned attempt from acquiring the singleton and then publishing an engine nobody is
    waiting for, which would strand the lock against a successor attempt.
    */
    if (attempt.abandoned) {
      throw new EngineStartTimeoutError(
        projectId,
        attempt.stage,
        this.engineStartTimeoutMs,
        this.describeDeadlineEvidence(attempt),
      );
    }

    // Acquire the per-machine singleton guard before spinning up any engine
    // subsystems. This prevents two fusion processes from running engines for
    // the same project on one machine.
    attempt.stage = "singleton-acquire";
    const singleton = await acquireEngineSingleton(
      projectId,
      runtimeConfig.workingDirectory,
      (err) => {
        runtimeLog.warn(
          `Engine singleton lock for ${projectId} was compromised: ${err.message}`,
        );
      },
    ).catch((err) => {
      if (err instanceof EngineAlreadyRunningError) {
        // An engine IS running for this project — another fusion process owns
        // it. Record it so the dashboard reports the engine as available, and
        // log only on the first detection to avoid spamming every 30s
        // reconciliation tick while the other process stays alive.
        if (!this.externalEngines.has(projectId)) {
          runtimeLog.warn(
            `Refusing to start engine for ${projectId}: ${err.message}`,
          );
        }
        this.externalEngines.add(projectId);
      }
      throw err;
    });
    this.singletonLocks.set(projectId, singleton);
    // Acquiring the singleton proves no other process owns the engine, so clear
    // any prior "owned by another process" marker now — before engine.start().
    // If start fails below we release the lock and a later tick retries; leaving
    // the marker set here would make hasRunningEngine() report a phantom engine.
    this.externalEngines.delete(projectId);

    const engine = new ProjectEngine(
      runtimeConfig,
      this.centralCore,
      engineOptions,
    );

    attempt.stage = "runtime-start";
    try {
      await engine.start();
    } catch (err) {
      // If engine start fails we must release the singleton so a retry can
      // re-acquire it.
      await this.releaseSingleton(projectId);
      throw err;
    }

    /*
    FNXC:EngineStartAttemptTruth 2026-11-07-13:20 (RUFU-496):
    A start that finished AFTER its own deadline must not publish. The dashboard already told the
    operator the start failed and reconciliation may have launched a successor, so publishing here
    would either double-start the project's lanes or hand back an engine no lifecycle owner holds.
    Tearing down (stop + release the singleton) is the only disposition that leaves the manager
    consistent for the next attempt.
    */
    if (attempt.abandoned) {
      await engine.stop().catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        runtimeLog.warn(`Discarded engine stop error for ${projectId}: ${message}`);
      });
      await this.releaseSingleton(projectId);
      throw new EngineStartTimeoutError(
        projectId,
        attempt.stage,
        this.engineStartTimeoutMs,
        this.describeDeadlineEvidence(attempt),
      );
    }

    this.engines.set(projectId, engine);
    /*
    FNXC:EngineStartAttemptTruth 2026-11-07-13:20 (RUFU-496):
    The pending-entry clear moved to `boundToDeadline`, which is token-guarded and also clears the
    stall/deadline timers. `attempt.stage = "started-hook"` records the last boundary that can still
    fail before the engine is considered up.
    */
    attempt.stage = "started-hook";
    /*
    FNXC:ChatRestartAutoContinue 2026-09-17-21:05:
    Engines start lazily, after the dashboard has installed its engine-started hook; the hook is
    where the dashboard attaches per-engine services (chat restart-continuation) that the engine
    must not construct itself. A throwing hook may never fail engine start.
    */
    try {
      await this.engineStartedHook?.(engine);
    } catch (hookErr: unknown) {
      runtimeLog.warn(`engine-started hook failed for ${projectId}: ${hookErr instanceof Error ? hookErr.message : String(hookErr)}`);
    }
    runtimeLog.log(
      `Started engine for ${project.name ?? projectId} (${projectId})`,
    );
    /*
    FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
    The mode this manager just carried into `buildRuntimeConfig` is now reported against what actually
    started. `central.projects.isolation_mode` accepts `child-process` on every surface, but the only
    construction of a `ChildProcessRuntime` lives in `ProjectManager.addRuntime()`, which runs exclusively
    under `HybridExecutor` — and `hybrid-executor-gate.ts` refuses that executor on a local-only single-node
    install (`single-node-local-only`). On such a host this manager started an in-process `ProjectEngine` and
    said nothing: measured in production, `UPDATE central.projects.isolation_mode = 'child-process'` plus a
    restart yielded no worker process, no log line, and no error, while `docs/architecture.md` asserted the
    opposite. The gate decision is correct (a second `InProcessRuntime` per project plus ~7 s cold start is a
    real cost) and stays untouched; the silence was the defect.

    Placement: AFTER the engine is published and started, so this reports the measured outcome rather than a
    prediction, and inside `createAndStart` — which runs only for a real start, never on the 30 s
    reconciliation pass. That is what bounds this to one line and one row per start; the same anti-spam intent
    as the "log only on the first detection" note above. A project that never asked for `child-process`
    (the honest in-process default, `null`, or an unknown string coerced upstream) emits neither.

    FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P0: the claim is now ASKED, not assumed.
    The stored mode alone is not evidence that this process cannot honor it: where the gate says `enabled`
    (a remote node is registered, or `FUSION_HYBRID_EXECUTOR=1`), `HybridExecutor.initialize` does build a real
    `ChildProcessRuntime` for this same project through `ProjectManager.addRuntime()`, and on that host the
    refusal sentence — "was not applied … this host cannot run a child-process runtime" — would be false, and
    the durable row would make the one queryable piece of evidence this card introduces unable to tell
    "not applied" from "applied". So the report consults the SAME predicate the boot paths use
    (`shouldUseHybridExecutor`, imported, never edited) and stays silent when it reports `enabled`. Awaited
    here, after the start, because a fire-and-forget probe would let the sentence arrive after the caller has
    already been handed the engine; awaiting is bounded by {@link ISOLATION_CAPABILITY_PROBE_TIMEOUT_MS} and
    can therefore never delay the start itself, which is what the original placement note meant.
    */
    await this.reportUnhonoredIsolationMode(project, engine);
    attempt.stage = "complete";

    return engine;
  }

  /**
   * FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
   * Say out loud that a stored `child-process` mode did not take effect here. Two surfaces, one measurement:
   * the `runtimeLog.warn` for whoever reads the log, and one `project:isolation-mode-refused` row for a
   * query an operator can run afterwards.
   *
   * Telemetry can never gate a boot: the row is FIRED with `void` and never awaited before the start, the
   * store read is contained, and `emitBoundedRunAudit` absorbs an absent, throwing, rejecting, or
   * never-settling sink. A store that cannot answer therefore costs the row, not the engine.
   *
   * FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P0: neither surface fires unless this
   * process genuinely cannot honor the mode, and the question is asked of the gate rather than guessed from
   * the stored row. The probe sits in its own `try` because this runs AFTER the engine is published: a
   * capability question that could throw would turn a healthy boot into a rejected `ensureEngine`, which is a
   * worse lie than the silence this card removed. A probe that cannot answer counts as "cannot honor" — the
   * same way the gate itself maps a failed `listNodes()` to `central-unavailable` / `enabled: false` — so a
   * lost probe costs a conservative sentence, never a fresh silence.
   */
  private async reportUnhonoredIsolationMode(
    project: RegisteredProject,
    engine: ProjectEngine,
  ): Promise<void> {
    const requested = project.isolationMode as string | null | undefined;
    if (!needsHonorBoundIsolationRuntime(requested)) return;

    let canHonorIsolationMode: boolean;
    try {
      canHonorIsolationMode = (await resolveIsolationHostCapability(this.centralCore)).enabled === true;
    } catch {
      // `shouldUseHybridExecutor` already swallows its own read failures; this is belt-and-braces so no
      // capability question can ever be the thing that fails a start that already succeeded.
      canHonorIsolationMode = false;
    }
    if (canHonorIsolationMode) return;

    runtimeLog.warn(
      buildIsolationRefusalMessage({
        projectLabel: project.name ?? project.id,
        requestedMode: requested as string,
      }),
    );

    let store: RunAuditSinkHost;
    try {
      store = engine.getTaskStore();
    } catch {
      // The log line already told the operator the truth; a missing store cannot undo that.
      return;
    }

    void emitBoundedRunAudit(
      store,
      {
        // Taskless advisory row: `target` is a NOT NULL column, so it names the project rather than being
        // omitted, which would be a failed insert and not a silent no-op.
        agentId: "engine-manager",
        runId: `${project.id}:isolation-refusal`,
        domain: "database",
        mutationType: "project:isolation-mode-refused",
        target: project.id,
        metadata: {
          projectId: project.id,
          projectName: project.name ?? null,
          requestedIsolationMode: CHILD_PROCESS_ISOLATION_MODE,
          effectiveIsolationMode: IN_PROCESS_ISOLATION_MODE,
          reason: ISOLATION_REFUSAL_REASON,
        },
      },
      { log: runtimeLog },
    );
  }

  /*
  FNXC:EngineStartDiagnostics 2026-12-18-16:55 (RUFU-1309):
  One observer per attempt, closing over the attempt token and its trail. It consumes the
  `onBootStage` events the store boot already emits (the same seam the CLI's `[taskstore-boot]`
  line consumes) and records only TERMINAL rows: `state:"started"` announcements are not
  measurements. Severity follows docs/diagnostics.md: debug() per recorded phase on the healthy
  path, warn() for a refused phase and for a phase over ENGINE_START_SLOW_PHASE_MS. Every line
  names the project id and the attempt token so two concurrent boots cannot be conflated, and no
  line carries a BootStage field that could hold connection material (phase name + durations only).

  FNXC:BearerTokenSink 2026-12-18-18:05 (RUFU-1309):
  The local is spelled `attemptSeq`, never `token`: the bearer-token sink guard keys on the bare
  identifier `token` at any logger call site, and this value is a per-attempt counter, not a
  credential. Naming it what it is keeps the guard honest without an allowlist entry.
  */
  private buildBootStageObserver(projectId: string, attempt: StartAttemptRecord): (stage: BootStage) => void {
    const attemptSeq = attempt.token;
    const trace = attempt.trace;
    return (stage) => {
      if (stage.state === "started") return;
      trace.record(attemptSeq, { phase: stage.phase, outcome: stage.ok ? "ok" : "refused" });
      const duration = Math.max(0, Math.round(stage.durationMs));
      if (!stage.ok) {
        runtimeLog.warn(
          `[engine-start] project ${projectId} attempt ${attemptSeq}: boot phase "${stage.phase}" refused after ${duration}ms`,
        );
      } else if (duration >= ENGINE_START_SLOW_PHASE_MS) {
        runtimeLog.warn(
          `[engine-start] project ${projectId} attempt ${attemptSeq}: boot phase "${stage.phase}" took ${duration}ms ` +
          `(slow-phase budget ${ENGINE_START_SLOW_PHASE_MS}ms; reporting only - nothing is cancelled)`,
        );
      } else {
        runtimeLog.debug(
          `[engine-start] project ${projectId} attempt ${attemptSeq}: boot phase "${stage.phase}" completed in ${duration}ms`,
        );
      }
    };
  }

  private async buildRuntimeConfig(
    project: RegisteredProject,
    attempt: StartAttemptRecord,
  ): Promise<ProjectRuntimeConfig> {
    attempt.stage = "working-directory";
    const workingDirectory = await this.centralCore.resolveLocalProjectWorkingDirectory(project.id);
    // `resolveStartupConcurrency` may open the project's TaskStore to read live settings. That is the
    // boundary a second-process project wedges at when its store cannot be opened, and it sits
    // BEFORE the singleton guard, which is why external ownership was never recorded for it.
    attempt.stage = "startup-concurrency";
    const capacity = await this.resolveStartupConcurrency(project, workingDirectory, attempt);

    return {
      projectId: project.id,
      workingDirectory,
      isolationMode:
        (project.isolationMode as "in-process" | "child-process") ??
        "in-process",
      maxConcurrent: capacity.maxConcurrent,
      maxWorktrees: capacity.worktreeLimit ?? capacity.maxConcurrent,
      onMigrationProgress: this.options.onMigrationProgress,
      /*
      FNXC:EngineStartDiagnostics 2026-12-18-16:55 (RUFU-1309):
      The SECOND silent store boot in the same start: InProcessRuntime.start() boots the engine's
      own TaskStore with no observer, so a hang at stage `runtime-start` left no trail. The same
      attempt observer rides the runtime config so that boot is attributed to this attempt too.
      */
      onBootStage: this.buildBootStageObserver(project.id, attempt),
    };
  }

  /*
  FNXC:CapacityModel 2026-08-21-15:45:
  FN-9185 makes live project settings authoritative even while a runtime is starting.
  The registry snapshot is used only when a project-scoped TaskStore cannot be opened; this avoids
  constructing a startup capacity from a stale central record that omits a persisted project override.
  */
  private async resolveStartupConcurrency(
    project: RegisteredProject,
    workingDirectory: string,
    attempt: StartAttemptRecord,
  ) {
    const externalStore = this.options.externalTaskStore;
    const sharedExternalStore = externalStore && sameProjectRoot(externalStore.getRootDir(), workingDirectory)
      ? externalStore
      : undefined;
    /*
    FNXC:EngineStartBounds 2026-12-22-02:25:
    RUFU-1309's observer stays attached to the shared probe: boot phases and the settings-read leg
    remain attributable to this attempt. The inner bound is independent of the outer 600 s deadline.
    */
    const observer = this.buildBootStageObserver(project.id, attempt);
    const timeoutMs = Math.min(
      this.options.startupCapacityProbeTimeoutMs ?? DEFAULT_STARTUP_CAPACITY_PROBE_TIMEOUT_MS,
      this.engineStartTimeoutMs,
    );
    const result = await probeStartupCapacity({
      project,
      workingDirectory,
      timeoutMs,
      externalTaskStore: sharedExternalStore,
      onBootStage: observer,
      onSettingsRead: (event) => observer({
        phase: "settings-read",
        durationMs: event.durationMs,
        ok: event.ok,
      }),
    });

    if (result.source === "project-settings") {
      /* Only a value consumed by THIS start clears the episode. A late success after a timeout
         returns through the fallback arm and deliberately leaves the degradation record intact. */
      this.capacityProbeFailures.delete(project.id);
      return result.capacity;
    }

    // A missing working directory returns the snapshot without attempting or recording a probe.
    if (!result.boundary) return result.capacity;

    /*
    FNXC:CapacityProbeAttribution 2026-11-28-07:01 (RUFU-1235):
    The fallback stays - a project must still boot when its scoped store cannot be opened - but the
    named project, boundary, failure, and count are recorded and readable. A degraded read is not a
    start failure and never arms start backoff.
    */
    const prior = this.capacityProbeFailures.get(project.id);
    const failures = (prior?.failures ?? 0) + 1;
    const message = result.message ?? "startup capacity probe did not settle";
    this.capacityProbeFailures.set(project.id, {
      at: Date.now(),
      failures,
      message,
      fellBackTo: "registry-snapshot",
      boundary: result.boundary,
      ...(result.timedOut !== undefined ? { timedOut: result.timedOut } : {}),
    });
    const boundClause = result.timedOut ? `; bound ${timeoutMs}ms` : "";
    runtimeLog.warn(
      `Capacity probe for project ${project.id} could not read live settings ` +
      `(attempt ${failures}; boundary ${result.boundary}${boundClause}); using the registry snapshot: ${message}`,
    );
    return result.capacity;
  }

  private buildEngineOptions(
    project: RegisteredProject,
    workingDirectory: string,
    overrides?: Partial<ProjectEngineOptions>,
  ): ProjectEngineOptions {
    /*
    FNXC:FasterStartup 2026-07-14-23:55 / 2026-07-15-00:40:
    Share the CLI-booted TaskStore only when the engine's working directory is
    the same project root as the store. Compare realpath when available so a
    symlinked CLI cwd and a registry-canonical path still share one pool
    (Greptile: path.resolve alone double-boots symlink aliases).
    */
    const sharedStore = this.options.externalTaskStore;
    const shareForThisProject = Boolean(
      sharedStore
      && sameProjectRoot(sharedStore.getRootDir(), workingDirectory),
    );
    return {
      projectId: project.id,
      cliPackageVersion: this.options.cliPackageVersion,
      getMergeStrategy: this.options.getMergeStrategy,
      processPullRequestMerge: this.options.processPullRequestMerge,
      createGroupPr: this.options.createGroupPr,
      syncGroupPr: this.options.syncGroupPr,
      prNodeGithubOps: this.options.prNodeGithubOps,
      createPrNodeGithubOps: this.options.createPrNodeGithubOps,
      createMissionValidationEvidenceProvider: this.options.createMissionValidationEvidenceProvider,
      prReconcileGithubOps: this.options.prReconcileGithubOps,
      getTaskMergeBlocker: this.options.getTaskMergeBlocker,
      onInsightRunProcessed: this.options.onInsightRunProcessed,
      ...(shareForThisProject && sharedStore ? { externalTaskStore: sharedStore } : {}),
      ...overrides,
    };
  }
}

/**
 * FNXC:FasterStartup 2026-07-15-00:40:
 * Path identity for externalTaskStore matching: resolve then realpath so
 * symlinked project roots compare equal to their canonical registry path.
 */
function sameProjectRoot(a: string, b: string): boolean {
  const normalize = (p: string): string => {
    const resolved = pathResolve(p);
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  };
  return normalize(a) === normalize(b);
}
