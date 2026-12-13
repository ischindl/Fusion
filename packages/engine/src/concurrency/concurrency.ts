import {
  compareTasksByQueueOrder,
  countRunningAgentTasks,
  enrichRunningAgentTaskShape,
  isTaskExternallyBlocked,
  isWorktreeCapacityHolder,
  runningAgentTaskHoldReasons,
  type RunningAgentHoldReason,
  resolveMaxConcurrentSetting,
  prefetchWorkflowSelections,
  resolveWorkflowIrForTask,
  taskHoldsUnmergedCheckout,
  type Task,
  type WorkflowIr,
  type WorkflowIrResolverStore,
  type WorkflowSelectionCache,
} from "@fusion/core";
/*
FNXC:PlanningClaimLiveness 2026-11-28-06:39 (RUFU-616 Step 2):
The capacity read takes the CAPACITY disposition of the shared planning-liveness reading, not the
refusal-lane one. `isPlanningLive` fails live — correct where the question is "may I destroy this?" —
but a charged `maxConcurrent` slot is not a refusal, it is a denial of service to every other card: a
liveness read that could not be observed was previously indistinguishable from a live planner, and the
measured shape was `claimed == maxConcurrent` with `processingCount: 0`.
*/
import { isPlanningClaimLive } from "../agents/planning-liveness.js";
import { applyPlanningRecencyPartition, type PlanningRecencyPolicy } from "./planning-recency-partition.js";
import { createLogger } from "../logger.js";
/* RUFU-200: the worktree-capacity count answers the same checkout-emptiness question the lease
   classifier answers, through the SAME registry-shared prover, so admission and the capacity
   readout can never disagree about the same card.
   FNXC:ExternalBlock 2026-10-19-20:28 (RUFU-374) widens that single answer to the external-block
   branch of the AGENT dimension: one prover, one verdict per (path, baseRef), shared by both gates. */
import {
  proveDormantCheckoutEmptiness,
  type CheckoutEmptinessProver,
} from "../worktree/checkout-emptiness.js";
import type { IntegrationBranchSettings } from "../merge/integration-branch.js";
import { createRepeatSuppressedLog } from "../util/repeat-suppressed-log.js";

const concurrencyLog = createLogger("concurrency");

/** Priority level for merge agents — served first. */
export const PRIORITY_MERGE = 2;
/** Priority level for execution agents — served after merge, before specify. */
export const PRIORITY_EXECUTE = 1;
/** Priority level for specification/triage agents — served last (default). */
export const PRIORITY_SPECIFY = 0;

/*
FNXC:CapacityModel 2026-09-01-14:49:
Agent admission reads only `maxConcurrent`: it bounds provider/LLM load across every AI-active task.
Execution-worktree capacity is an independent optional gate owned by the admission coordinator.
*/
export function resolveAgentCapacityLimit(params: {
  maxConcurrent?: unknown;
}): number {
  return resolveMaxConcurrentSetting(params);
}

/** Every admission owner reports the exhausted gate from that gate's own snapshot. */
export function formatAdmissionCapacityQueuedReason(params: {
  /*
  FNXC:PlanningConcurrencyCap 2026-12-12-14:31 (RUFU-1440):
  `maxPlanningConcurrency` names the planning-lane cap as its own gate value. It is additive: the two
  shipped values keep their meaning, and the planning arm reports the PLANNING count against the
  PLANNING limit so the mirrored sentence never says "maxConcurrent exhausted" while the project cap
  still had room (the wrong-knob trap RUFU-393 documents for WIP-admission labels).

  FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
  `maxNodePlanningConcurrency` names the PER-NODE planning parameter as its own gate value. Same
  additive rule and the same wrong-knob trap one rung deeper: a stall bound by the node parameter
  must never name the project setting, because the operator's remedy for the two knobs is different
  (edit the node row vs edit project settings).
  */
  gate: "maxConcurrent" | "maxWorktrees" | "maxPlanningConcurrency" | "maxNodePlanningConcurrency";
  limit: number;
  claimed: number;
  holderTaskIds: Iterable<string>;
}): string {
  const holders = [...new Set(params.holderTaskIds)].sort();
  return `queued — ${params.gate} capacity exhausted: used=${params.claimed}/${params.limit}; gate=${params.gate}; holders=${holders.join(",") || "none"}`;
}

/*
FNXC:TaskQueueOrder 2026-09-17-12:07:
FN-509 DELETED `admissionLanePriority`. The lane is still recorded — capacity reporting and the
per-lane reservation handoff both read it — but it no longer ORDERS anything: a review candidate no
longer overtakes an execute or planning candidate that has been waiting longer. Ranking across
lanes was a hidden priority: the operator asked for one chronological queue plus an explicit Boost,
and a lane rank silently reintroduced "some cards jump the line" under a different name.
*/
/** Lifecycle lanes recorded by the project admission coordinator. */
export type AdmissionLane = "review" | "execute" | "planning";

/** A task waiting to enter one of the top-level agent lanes. */
export interface AdmissionCandidate {
  taskId: string;
  projectId: string;
  /** Explicit lifecycle ownership. Reporting and reservation handoff only — never an order. */
  lane: AdmissionLane;
  /** Starting this candidate will occupy a new execution-worktree slot. */
  consumesWorktree: boolean;
  createdAt?: string;
  /*
  FNXC:TaskQueueOrder 2026-09-17-12:07:
  The card's Boost scope, carried so the coordinator ranks candidates with exactly the comparator
  the board displays. Omitting these three fields does not fail loudly — it silently makes a Boost
  ineffective in admission while it still shows at the head of the column — so every provider must
  pass them through.
  */
  column?: string;
  columnMovedAt?: string;
  queueBoost?: Task["queueBoost"];
  /** Records ownership of the host reservation before the lane starts. */
  reserve?: () => void;
  /**
   * Starts the owning lane after this coordinator has atomically reserved a slot.
   * Return `false` when the lane rejects the handoff before it has accepted the
   * reservation; this makes the coordinator release capacity in one place.
   */
  start: () => Promise<boolean | void>;
}

/** A lane contributes its current ready work on every project admission pass. */
export interface AdmissionProvider {
  projectId: string;
  refresh: () => Promise<AdmissionCandidate[]>;
}

/*
FNXC:ConcurrencyAdmission 2026-08-01-15:42 / FNXC:TaskQueueOrder 2026-09-17-12:07:
FN-8705's lane rank ("review before execute before planning") is REPLACED by FN-509's single
chronological order across every lane: an effective Boost first, then creation oldest-first, then
the deterministic id tiebreak. Custom workflow column names and provider IDs still cannot influence
it, which was the original point; the difference is that the lifecycle lane cannot either.

This is the order candidates are TRIED in, not permission to start. A card whose capacity, overlap,
dependency, approval or pause gate still refuses keeps its place while the coordinator moves on to
the next admissible candidate.
*/
export function compareAdmissionCandidates(
  a: Pick<AdmissionCandidate, "taskId" | "createdAt" | "column" | "columnMovedAt" | "queueBoost">,
  b: Pick<AdmissionCandidate, "taskId" | "createdAt" | "column" | "columnMovedAt" | "queueBoost">,
): number {
  return compareTasksByQueueOrder(
    { id: a.taskId, createdAt: a.createdAt ?? "", ...(a.column !== undefined ? { column: a.column } : {}), ...(a.columnMovedAt !== undefined ? { columnMovedAt: a.columnMovedAt } : {}), ...(a.queueBoost ? { queueBoost: a.queueBoost } : {}) },
    { id: b.taskId, createdAt: b.createdAt ?? "", ...(b.column !== undefined ? { column: b.column } : {}), ...(b.columnMovedAt !== undefined ? { columnMovedAt: b.columnMovedAt } : {}), ...(b.queueBoost ? { queueBoost: b.queueBoost } : {}) },
  );
}

/**
 * How long an admission caller waits for the project's currently-registered drain, and the same
 * bound applied to that drain's own read awaits.
 *
 * FNXC:PumpGuardOwnership 2026-11-13-08:35 (RUFU-593):
 * This is THE fix for the 113 force-opens in one production day. `admitNext` and `reserveIfAvailable`
 * both opened with `const existing = this.draining.get(projectId); if (existing) await existing;` — an
 * UNBOUNDED wait on another lane's drain body. Because the coordinator is one process-wide object
 * shared by the triage poll, the scheduler pass, the merge drain and the continuation drain, a single
 * wedged body (a provider `refresh()`, an `occupiedCount()` store read, a `winner.start()` handoff that
 * never returns) hung all four lanes at once — which is exactly why the operator's log shows the
 * `[plan]` and `[scheduler]` watchdog lines co-occurring. Bounding this wait is what lets a pump reach
 * its own `finally` and release its in-flight marker deterministically, instead of waiting for a
 * watchdog that fires after 2-10 minutes and then hangs on the same shared choke point itself.
 *
 * 30 s is chosen from what a legitimate drain actually does: in-memory provider `refresh()` fan-out
 * plus full-row store reads, and the planning/scheduler `start()` handoff returns immediately. It is
 * two orders of magnitude above an honest pass and one to two below the watchdogs it is meant to
 * pre-empt (triage 120 s, scheduler 600 s, merge 1 800 s). Overridable in tests via
 * `admissionDrainWaitTimeoutMs`, the way `mergeBodySettleTimeoutMs` is.
 */
export const ADMISSION_DRAIN_WAIT_TIMEOUT_MS = 30_000;

/**
 * Where a drain body is sitting right now. This is what decides whether an expired wait may evict it:
 * a read is harmless to abandon, a `start` may be mid-handoff.
 *
 * FNXC:PumpGuardOwnership 2026-11-13-08:35 (RUFU-593) Design lock B: a `start`-phase drain is NEVER
 * evicted. Unwinding a `start()` that may already have handed work off is worse than a slow one, so a
 * wedged handoff holds its callers past the bound (they are still released, as "no admission") and the
 * pump's own watchdog remains the fuse for that case.
 */
export type AdmissionDrainPhase = "read" | "start";

/**
 * A registered drain: the body promise plus the ownership facts a bare promise carried nowhere.
 *
 * FNXC:PumpGuardOwnership 2026-11-13-08:35 (RUFU-593):
 * The map used to hold `Promise<void>` only — no phase, no owner, no generation — so an evicted drain
 * could not be told apart from a live one, and "who is stuck" was unanswerable from the inside. The
 * record governs the MAP ENTRY; Design lock C (`drainIsOwned` at every mutation seam) is what disarms
 * the body itself. An `abandoned` flag alone would only have moved the wedge.
 */
interface AdmissionDrainRecord {
  readonly projectId: string;
  /** Which lanes this drain was refreshing, so an eviction names the wedged lane in the log. */
  readonly lane: string;
  /** Monotonic per-coordinator id. A successor's record never reuses a superseded generation. */
  readonly generation: number;
  /** Settles when the body finishes. Resolves (never rejects) so a waiter cannot produce an unhandled rejection. */
  readonly settled: Promise<void>;
  /** Resolve for {@link settled}; body-settle and abandonment both fire it. */
  readonly settle: () => void;
  readonly startedAt: number;
  phase: AdmissionDrainPhase;
  /** True once this drain lost the right to mutate: evicted, abandoned by its own read bound, or reset. */
  abandoned: boolean;
}

/*
FNXC:ConcurrencyAdmission 2026-08-03-12:00:
FN-8453 / #2359 requires a per-project oldest-first authority rather than
independent triage/execute/merge polls or semaphore lane priority. Lanes refresh
candidates then hand their starts here; nested runNested helpers are deliberately
not candidates because they remain parent-internal soft breaches.

FNXC:PumpGuardOwnership 2026-11-13-08:35 (RUFU-593):
The serialization this class provides stays, but it is now BOUNDED and OWNER-AWARE. Three rules a
reader must keep:
 1. A caller never waits a prior drain unboundedly (`acquireDrain`), and a timed-out wait performs no
    admission at all — it returns "nothing this call" rather than sneaking past the serialization.
 2. A drain is registered BEFORE its body runs. Previously the body was constructed first
    (`const drain = (async () => {...})()` and only then `this.draining.set(...)`), so two callers that
    both finished `await existing` could each build a drain and both `set`, leaving one running
    completely unregistered. Registration-first plus a re-check after every wait closes that.
 3. Every mutation seam re-proves ownership (`drainIsOwned`). A drain that lost the map entry cannot
    reserve, take a host slot, register a pre-held executor slot, or start a session.
*/
export class ProjectAdmissionCoordinator {
  private draining = new Map<string, AdmissionDrainRecord>();
  /** Generation source for drain records; monotonic and never reset, so an orphan cannot re-match. */
  private drainGeneration = 0;
  /** Overridable in tests via `admissionDrainWaitTimeoutMs`, mirroring `mergeBodySettleTimeoutMs`. */
  private admissionDrainWaitTimeoutMs = ADMISSION_DRAIN_WAIT_TIMEOUT_MS;
  /**
   * How many times a waiter re-checks the registration after a prior drain settles. Bounded so a
   * pathological hand-off chain cannot spin; exhausting it refuses the call, which is always safe.
   */
  private static readonly MAX_DRAIN_REGISTRATION_RECHECKS = 3;
  private providers = new Map<string, Map<string, AdmissionProvider>>();
  /*
  FNXC:PumpGuardOwnership 2026-12-02-11:05 (RUFU-593):
  A wedge is a STATE, not an event. A persistently frozen provider read makes every later pass on that
  project print the same abandonment or start-phase sentence, which buries the one line that says the lane
  actually wedged — the exact failure mode `createRepeatSuppressedLog` exists for. Instance-scoped, so a
  fresh coordinator (every test, every engine boot) starts with a clean keyspace and keys cannot collide
  across subsystems. Identical repeats drop to `debug()`; a CHANGED lane, phase, or project is a real
  transition and logs at full level again.
  */
  private readonly wedgeLog = createRepeatSuppressedLog();
  /**
   * Reservations bridge coordinator selection and durable task liveness. They
   * are deliberately project-scoped, so a prompt handoff cannot let a second
   * same-project admission observe stale persisted rows and exceed maxConcurrent.
   */
  private reservations = new Map<string, Map<string, { consumesWorktree: boolean }>>();

  private reserve(projectId: string, taskId: string, consumesWorktree: boolean): void {
    const tasks = this.reservations.get(projectId) ?? new Map<string, { consumesWorktree: boolean }>();
    tasks.set(taskId, { consumesWorktree });
    this.reservations.set(projectId, tasks);
  }

  /*
  FNXC:EventDrivenDispatch 2026-09-18-00:40:
  FN-519 — project-scoped subscribers woken when a shared reservation is actually returned.

  Returning the last slot is the moment ANOTHER card becomes admissible, and that card has no
  other owner: the departing lane only ran a pass of its own lane, and the continuation dispatcher
  kicks after settlement only when ITS OWN item became runnable again. So a waiting peer used to
  sit until a periodic tick. Subscribers are advisory (they trigger an existing admission pass,
  which re-applies every pause/dependency/capacity gate), project-scoped so no foreign project is
  woken, and isolated — a throwing subscriber must never be able to break the release itself,
  because a retained reservation is a permanent capacity leak.
  */
  private releaseListeners = new Map<string, Set<(taskId: string) => void>>();

  /** Subscribe to reservation releases for one project. Returns a disposer. */
  onReservationReleased(projectId: string, listener: (taskId: string) => void): () => void {
    const set = this.releaseListeners.get(projectId) ?? new Set<(taskId: string) => void>();
    set.add(listener);
    this.releaseListeners.set(projectId, set);
    return () => {
      const live = this.releaseListeners.get(projectId);
      if (!live) return;
      live.delete(listener);
      if (live.size === 0) this.releaseListeners.delete(projectId);
    };
  }

  /**
   * Whether this project already holds a pending reservation for exactly this candidate.
   *
   * RUFU-879 added this read for the execute lane's carried handoff. A cross-lane admission can give an
   * execute card capacity that its OWN lane has not spent yet, and the lane then meets that same card in
   * its next pass. Asking `admitNext` again at that moment is not a harmless double-check: the card's own
   * outstanding reservation is counted by `occupiedCount`, so the card is refused by the capacity its own
   * handoff took, and the caller's only options are a self-block or a second permit for one card. This
   * seam lets the owning lane ASK instead of guessing - it reports the reservation registry `admitNext`
   * itself writes, so the answer cannot drift from the state that decides admission. It is a query and
   * takes nothing: no reservation, no host slot, no claim is created here.
   */
  hasReservationFor(projectId: string, taskId: string): boolean {
    return this.reservations.get(projectId)?.has(taskId) === true;
  }

  releaseReservation(taskId: string): void {
    for (const [projectId, tasks] of this.reservations) {
      if (!tasks.delete(taskId)) continue;
      if (tasks.size === 0) this.reservations.delete(projectId);
      // Notified once per real release: a duplicate call finds nothing to delete and returns above.
      this.notifyReservationReleased(projectId, taskId);
      return;
    }
  }

  private notifyReservationReleased(projectId: string, taskId: string): void {
    for (const listener of [...(this.releaseListeners.get(projectId) ?? [])]) {
      try {
        listener(taskId);
      } catch (error) {
        concurrencyLog.warn(
          `Reservation-release listener failed for ${projectId}/${taskId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /*
  FNXC:ConcurrencyAdmission 2026-08-01-06:42:
  The process-wide coordinator outlives tests whose stubbed lane start never
  releases a reservation and whose processor is never stopped. Test-only reset
  and inspection seams clear every shared category and prove cleanliness
  observably, preventing silent project-capacity exhaustion in later tests.
  */
  clearReservationsForTests(): void {
    this.reservations.clear();
    // Abandon-and-settle before dropping the map: a test that clears mid-drain must not leave a
    // waiter parked on a record that no longer exists anywhere.
    for (const record of this.draining.values()) {
      record.abandoned = true;
      record.settle();
    }
    this.draining.clear();
    this.providers.clear();
    this.releaseListeners.clear();
  }

  inspectProjectStateForTests(projectId: string): {
    reservedCount: number;
    reservedWorktreeCount: number;
    draining: boolean;
    providerIds: string[];
  } {
    return {
      reservedCount: this.reservationCount(projectId),
      reservedWorktreeCount: this.reservationCount(projectId, true),
      draining: this.draining.has(projectId),
      providerIds: [...(this.providers.get(projectId)?.keys() ?? [])].sort(),
    };
  }

  /*
  FNXC:PumpGuardOwnership 2026-11-13-08:35 (RUFU-593):
  Separate readout on purpose. `inspectProjectStateForTests` has exact-shape (`toEqual`) assertions in
  concurrency.test.ts and triage.test.ts, so adding phase/owner keys there would break two unrelated
  suites for a diagnostic this task owns alone. This answers "which drain is registered here, in which
  phase, for how long, and has it been disarmed" — the four facts that made the production wedge
  unreadable, and the seam the eviction / non-eviction tests assert on.
  */
  inspectDrainForTests(projectId: string): {
    lane: string;
    phase: AdmissionDrainPhase;
    ageMs: number;
    generation: number;
    abandoned: boolean;
  } | undefined {
    const record = this.draining.get(projectId);
    if (!record) return undefined;
    return {
      lane: record.lane,
      phase: record.phase,
      ageMs: Date.now() - record.startedAt,
      generation: record.generation,
      abandoned: record.abandoned,
    };
  }

  /** Name the lanes a drain is about to refresh, so an eviction log line identifies the wedged lane. */
  private describeDrainLane(projectId: string, hasOneShotRefresh: boolean): string {
    const ids = [...(this.providers.get(projectId)?.keys() ?? [])];
    if (hasOneShotRefresh) ids.push("one-shot-refresh");
    return ids.length > 0 ? ids.join("+") : "no-registered-lane";
  }

  /**
   * Register a fresh drain for a project. Callers must go through {@link acquireDrain}, which refuses
   * while another drain owns the slot.
   */
  private beginDrain(projectId: string, lane: string): AdmissionDrainRecord {
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    const record: AdmissionDrainRecord = {
      projectId,
      lane,
      generation: ++this.drainGeneration,
      settled,
      settle,
      startedAt: Date.now(),
      phase: "read",
      abandoned: false,
    };
    // Registration happens before ANY body work, so a concurrent caller can never observe a project
    // with an in-flight but unregistered drain (the last-writer race this replaces).
    this.draining.set(projectId, record);
    return record;
  }

  /**
   * True while `record` is still THE registered, non-abandoned drain for its project.
   *
   * Design lock C: this is the check every mutation seam runs. Map identity plus the abandoned flag is
   * the whole test — an evicted or self-abandoned drain cannot reserve, acquire, register a pre-held
   * slot, or start a session, and reads (`occupiedCount`, `refresh()`) stay harmless without it.
   */
  private drainIsOwned(record: AdmissionDrainRecord): boolean {
    return !record.abandoned && this.draining.get(record.projectId) === record;
  }

  private setDrainPhase(record: AdmissionDrainRecord, phase: AdmissionDrainPhase): void {
    if (record.abandoned) return;
    record.phase = phase;
  }

  /** End a drain: drop its map entry only if it is still the registered one, and always release waiters. */
  private endDrain(record: AdmissionDrainRecord): void {
    if (this.draining.get(record.projectId) === record) this.draining.delete(record.projectId);
    // Settle regardless of identity: an evicted body still reaches this finally, and its waiters were
    // already released by the eviction (resolving twice is a no-op).
    record.settle();
    /*
    FNXC:PumpGuardOwnership 2026-12-02-11:05 (RUFU-593): an honest end is what makes the NEXT wedge news
    again, so the suppressed-repeat memory is forgotten only on that path — never on the abandoned one, or
    a still-frozen lane would reprint its sentence every pass.
    */
    if (!record.abandoned) this.clearWedgeLogKeys(record.projectId);
  }

  private clearWedgeLogKeys(projectId: string): void {
    this.wedgeLog.clear(`drain:${projectId}`);
    this.wedgeLog.clear(`start-wait:${projectId}`);
  }

  /**
   * Disarm a drain and hand its slot back. Used by the waiter-side eviction, by a body whose own read
   * bound expired, and by the test reset.
   */
  private abandonDrain(record: AdmissionDrainRecord, reason: string): void {
    if (record.abandoned) return;
    record.abandoned = true;
    // Repeat-suppressed: a lane that stays wedged re-wedges on every pass, and only the first says so.
    this.wedgeLog.logOnce(
      concurrencyLog,
      `drain:${record.projectId}`,
      `${record.lane}|${record.phase}`,
      `Admission drain abandoned for ${record.projectId} after ${Date.now() - record.startedAt}ms `
      + `(lane=${record.lane}, phase=${record.phase}, generation=${record.generation}): ${reason}`,
      "warn",
    );
    this.endDrain(record);
  }

  /**
   * Await a registered drain under the bound.
   *
   * @returns true when it settled inside the bound, false when the bound expired.
   */
  private awaitDrain(record: AdmissionDrainRecord, remainingMs: number): Promise<boolean> {
    if (remainingMs <= 0) return Promise.resolve(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), remainingMs);
      // Never hold the process open for a wait that exists to bound someone else's hang.
      timer.unref?.();
    });
    const waiter: Promise<boolean> = Promise.race([record.settled, timeout]).then((result) => {
      if (result === "timeout") return false;
      return true;
    });
    return waiter.finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /**
   * Take the project's drain slot, or refuse.
   *
   * FNXC:PumpGuardOwnership 2026-11-13-08:35 (RUFU-593) — this replaces both
   * `const existing = this.draining.get(...); if (existing) await existing;` sites, which were the
   * cross-lane choke point. Design lock B decides what an expired bound may do:
   *  - a read-phase drain is abandoned (authority revoked, entry removed, the wedged lane named in the
   *    log) so the NEXT call starts fresh;
   *  - a `start`-phase drain is left exactly where it is, because unwinding a possibly-accepted handoff
   *    is worse than a slow one.
   * Either way the current call admits nothing: bounding the wait must not silently bypass the
   * serialization the coordinator exists to provide.
   */
  private async acquireDrain(projectId: string, lane: string): Promise<AdmissionDrainRecord | undefined> {
    const waitDeadlineAt = Date.now() + this.admissionDrainWaitTimeoutMs;
    for (let rechecks = 0; rechecks <= ProjectAdmissionCoordinator.MAX_DRAIN_REGISTRATION_RECHECKS; rechecks += 1) {
      const prior = this.draining.get(projectId);
      if (!prior) return this.beginDrain(projectId, lane);
      if (!(await this.awaitDrain(prior, waitDeadlineAt - Date.now()))) {
        if (prior.phase === "start") {
          // Repeat-suppressed on the wedged handoff, not on the generation: a new `start` is a new event,
          // waiting longer behind the SAME one is not.
          this.wedgeLog.logOnce(
            concurrencyLog,
            `start-wait:${projectId}`,
            `${prior.lane}|${prior.generation}`,
            `Admission wait for ${projectId} expired after ${this.admissionDrainWaitTimeoutMs}ms with the `
            + `drain in start phase (lane=${prior.lane}, generation=${prior.generation}) — not evicting a `
            + `possible in-flight handoff; this call admits nothing and the owning pump's watchdog stays the fuse`,
            "warn",
          );
          return undefined;
        }
        this.abandonDrain(prior, `a waiting admission caller exceeded ${this.admissionDrainWaitTimeoutMs}ms`);
        return undefined;
      }
      // The prior settled while we were parked. Another waiter may have registered its own drain in
      // that window, so the loop re-checks the registration instead of assuming the slot is free.
    }
    concurrencyLog.warn(
      `Admission for ${projectId} exhausted its drain-registration re-checks — admitting nothing this call`,
    );
    return undefined;
  }

  /**
   * Run one of a drain's READ awaits under the same bound.
   *
   * A timed-out read abandons the drain: the body cannot go on computing capacity from a snapshot it
   * will never see, and every later mutation seam then refuses it. Body errors propagate unchanged — a
   * throwing provider `refresh()` still rejects the caller exactly as before.
   */
  private async boundedDrainRead<T>(
    record: AdmissionDrainRecord,
    what: string,
    work: () => Promise<T> | T,
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    if (!this.drainIsOwned(record)) return { ok: false };
    const timeoutMs = this.admissionDrainWaitTimeoutMs;
    const reading = Promise.resolve().then(work);
    if (timeoutMs <= 0) {
      return { ok: true, value: await reading };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
      timer.unref?.();
    });
    try {
      const result = await Promise.race([reading, timeout]);
      if (result !== "timeout") return { ok: true, value: result as T };
      // The read outlived its bound. Silence its eventual settlement so an abandoned provider read
      // cannot surface as an unhandled rejection, then disarm the drain that can no longer act.
      void reading.catch(() => undefined);
      this.abandonDrain(record, `bounded read of ${what} exceeded ${timeoutMs}ms`);
      return { ok: false };
    } catch (error) {
      // Preserve the old contract: a lane that throws fails the admission, it does not quietly widen it.
      this.abandonDrain(record, `read threw: ${error instanceof Error ? error.name : "unknown"}`);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private reservationCount(projectId: string, worktreeOnly = false): number {
    const reservations = this.reservations.get(projectId);
    if (!reservations || !worktreeOnly) return reservations?.size ?? 0;
    let count = 0;
    for (const reservation of reservations.values()) {
      if (reservation.consumesWorktree) count += 1;
    }
    return count;
  }

  private reservationTaskIds(projectId: string, worktreeOnly: boolean): string[] {
    const reservations = this.reservations.get(projectId);
    if (!reservations) return [];
    const ids: string[] = [];
    for (const [taskId, reservation] of reservations) {
      if (!worktreeOnly || reservation.consumesWorktree) ids.push(taskId);
    }
    return ids;
  }

  private async occupiedCount(params: {
    projectId: string;
    claimed: () => Promise<number> | number;
    claimedTaskIds?: () => Promise<Iterable<string>> | Iterable<string>;
    worktreeOnly?: boolean;
  }): Promise<number> {
    /*
    FNXC:ConcurrencyAdmission 2026-08-01-07:35:
    A durable handoff can release its in-memory reservation while an asynchronous task snapshot is
    being read. The snapshot then predates the durable row while a post-read reservation lookup
    postdates its release, making one real holder disappear between the two ledgers. Union the
    reservations observed on both sides of the read so that transfer window is conservatively
    counted once. The next admission gets a fresh durable snapshot and naturally sheds the old id.
    */
    const worktreeOnly = params.worktreeOnly === true;
    const reservations = new Set(this.reservationTaskIds(params.projectId, worktreeOnly));
    const claimed = await params.claimed();
    for (const taskId of this.reservationTaskIds(params.projectId, worktreeOnly)) reservations.add(taskId);
    if (!params.claimedTaskIds) return claimed + reservations.size;
    const claimedIds = new Set(await params.claimedTaskIds());
    for (const taskId of this.reservationTaskIds(params.projectId, worktreeOnly)) reservations.add(taskId);
    let pendingReservations = 0;
    for (const taskId of reservations) {
      if (!claimedIds.has(taskId)) pendingReservations += 1;
    }
    return claimed + pendingReservations;
  }

  /**
   * Reserve only for compatibility callers that cannot supply a lifecycle candidate.
   * Top-level production lanes must use admitNext so refreshed higher-priority work
   * is considered before this project capacity is claimed.
   */
  async reserveIfAvailable(params: {
    projectId: string;
    taskId: string;
    consumesWorktree: boolean;
    maxConcurrent: number;
    claimed: () => Promise<number> | number;
    claimedTaskIds?: () => Promise<Iterable<string>> | Iterable<string>;
  }): Promise<boolean> {
    /*
    FNXC:PumpGuardOwnership 2026-11-13-08:35 (RUFU-593):
    The idempotent "you already hold this reservation" answer is a pure in-memory read, so it is taken
    BEFORE the bounded drain wait. Read inside the old body it cost nothing to move, and leaving it
    behind the wait would let a wedged foreign drain turn "this task already owns a slot" into a
    refusal — a capacity answer that changes with the caller's luck, which is the class of bug this
    task is removing rather than adding to.
    */
    if (this.reservations.get(params.projectId)?.has(params.taskId)) return true;
    const record = await this.acquireDrain(params.projectId, `compat-reserve:${params.taskId}`);
    if (!record) return false;
    try {
      // Design lock C: an abandoned drain performs no reservation, even though it is still running.
      if (!this.drainIsOwned(record)) return false;
      const occupied = await this.boundedDrainRead(record, "occupiedCount", () => this.occupiedCount(params));
      if (!occupied.ok) return false;
      if (occupied.value >= params.maxConcurrent) return false;
      // Re-prove ownership immediately before the mutation: the read above was an await point, so this
      // drain may have been evicted while it was computing.
      if (!this.drainIsOwned(record)) return false;
      this.reserve(params.projectId, params.taskId, params.consumesWorktree);
      return true;
    } finally {
      this.endDrain(record);
    }
  }

  /** Register a lane's refresh source. Re-registering replaces its prior source. */
  registerProvider(providerId: string, provider: AdmissionProvider): () => void {
    const projectProviders = this.providers.get(provider.projectId) ?? new Map<string, AdmissionProvider>();
    projectProviders.set(providerId, provider);
    this.providers.set(provider.projectId, projectProviders);
    return () => {
      const current = this.providers.get(provider.projectId);
      current?.delete(providerId);
      if (current?.size === 0) this.providers.delete(provider.projectId);
    };
  }

  async admitNext(params: {
    projectId: string;
    maxConcurrent: number;
    claimed: () => Promise<number> | number;
    /** Canonically live task ids, used to de-duplicate reservations after persistence catches up. */
    claimedTaskIds?: () => Promise<Iterable<string>> | Iterable<string>;
    /** Optional execution-checkout dimension; omission means no worktree gate exists. */
    worktreeGate?: {
      limit: number;
      claimed: () => Promise<number> | number;
      claimedTaskIds?: () => Promise<Iterable<string>> | Iterable<string>;
    };
    /** One-shot source for callers that do not hold a durable lane registration. */
    refresh?: () => Promise<AdmissionCandidate[]>;
    semaphore?: Pick<AgentSemaphore, "tryAcquire" | "release">;
    /*
    FNXC:PlanningRecencyAdmission 2026-11-23-00:13 (RUFU-1168):
    An OPT-IN bounded newest-first partition applied to the already-sorted candidate list, for the caller that
    passes it. Omission is the whole compatibility story: no provider passes it, so every existing admission
    pass (execute, review, merge, and planning for a project that never opted in) is byte-identical.
    It is applied HERE, after `compareAdmissionCandidates`, and never inside that comparator, because the
    comparator is FN-509's single chronological contract and is also read by the file-scope lease gate and the
    gridlock detector. Passing a policy also cannot widen capacity: still at most ONE admission per call.
    */
    recencyPartition?: PlanningRecencyPolicy | null;
    /** Clock injected so the window test is deterministic under fake timers. */
    recencyNowMs?: number;
  }): Promise<string | undefined> {
    /*
    FNXC:PumpGuardOwnership 2026-11-13-08:35 (RUFU-593):
    This call used to open with `const existing = this.draining.get(projectId); if (existing) await
    existing;` — an unbounded wait on another lane's drain body, shared by all four engine pumps. It is
    now a bounded, owner-aware acquisition (`acquireDrain`), and a timed-out wait admits NOTHING: the
    bound releases the caller's hang, it does not license it to bypass the per-project serialization
    FN-8453 exists for. Capacity arithmetic is unchanged — still at most one admission per call, still
    one reservation per accepted candidate, still the decline-and-continue walk below.
    */
    const record = await this.acquireDrain(
      params.projectId,
      this.describeDrainLane(params.projectId, params.refresh !== undefined),
    );
    if (!record) return undefined;
    try {
      const providers = [...(this.providers.get(params.projectId)?.values() ?? [])];
      if (params.refresh) providers.push({ projectId: params.projectId, refresh: params.refresh });
      /*
      FNXC:PumpGuardOwnership 2026-11-13-08:35 (RUFU-593):
      The read awaits are bounded with the same constant. A provider `refresh()` (or the store read
      behind it — the Postgres pool carries no statement_timeout) that never settles used to make this
      drain immortal and therefore every other lane's next pass immortal behind it. An abandoned read
      ends the drain; the pump that called us then settles, and releases its own in-flight marker.
      */
      const refreshed = await this.boundedDrainRead(
        record,
        "provider refresh fan-out",
        () => Promise.all(providers.map((provider) => provider.refresh())),
      );
      if (!refreshed.ok) return undefined;
      const sortedCandidates = refreshed.value
        .flat()
        .filter((candidate) => candidate.projectId === params.projectId)
        .sort(compareAdmissionCandidates);
      const candidates = applyPlanningRecencyPartition(
        sortedCandidates,
        params.recencyPartition,
        params.recencyNowMs ?? Date.now(),
      );
      // FNXC:ConcurrencyAdmission 2026-08-03-06:41: FN-8453/#2359 requires
      // in-memory handoffs to count until they either become live or are dropped.
      // Persisted task rows lag a fire-and-forget lane start, so omitting these
      // reservations lets a second coordinator pass over-admit one project.
      const occupied = await this.boundedDrainRead(record, "occupiedCount", () => this.occupiedCount(params));
      if (!occupied.ok) return undefined;
      if (candidates.length === 0 || occupied.value >= params.maxConcurrent) return undefined;
      // Older test/runtime semaphore wrappers predate tryAcquire. They still
      // exercise project admission, while production semaphores atomically take
      // the host slot here.
      const hasReservableHostSlot = typeof params.semaphore?.tryAcquire === "function";
      /*
      FNXC:ConcurrencyAdmission 2026-07-26-09:45:
      Walk PAST a declining candidate instead of ending the pass on it. Previously only
      `candidates[0]` was ever considered: when the oldest candidate's lane refused the handoff
      (`start()` returning false — a merge id no longer in the queue, a duplicate/stale planner
      claim), this returned having admitted nothing, and the next pass re-selected the same
      still-declining winner. Oldest-first is a FAIRNESS order, not a permission for the oldest
      candidate to veto every younger lane's work: a lane that cannot start is not consuming
      capacity, so the slot belongs to the next candidate in age order.

      Ordering is preserved exactly — this only continues down the SAME sorted list, so a candidate
      is never overtaken by a younger one that could have waited. Still at most ONE admission per
      call, so no caller's capacity arithmetic changes. Each rejected attempt fully unwinds its own
      reservation and host slot before the next is tried, which is why the acquire/reserve pair
      moved inside the loop; a leak here would pin capacity permanently and is exactly the failure
      this function exists to prevent.
      */
      for (const winner of candidates) {
        // A declined handoff returns the drain to read work, so the next candidate is evictable again.
        this.setDrainPhase(record, "read");
        /*
        FNXC:CapacityModel 2026-09-01-14:49:
        A worktree-blocked execute candidate must not starve checkout-free planning candidates ordered
        behind it. Continue through the same deterministic candidate list; returning here would couple
        the two limits again even though the planning candidate consumes no execution-worktree slot.
        */
        if (winner.consumesWorktree && params.worktreeGate) {
          // Narrowed once: the nested callbacks below run after an await, where TS drops the guard's
          // narrowing of a property access on a parameter object.
          const worktreeGate = params.worktreeGate;
          const worktreeUsed = await this.boundedDrainRead(
            record,
            "worktree gate occupiedCount",
            () => this.occupiedCount({
              projectId: params.projectId,
              claimed: worktreeGate.claimed,
              claimedTaskIds: worktreeGate.claimedTaskIds,
              worktreeOnly: true,
            }),
          );
          if (!worktreeUsed.ok) return undefined;
          if (worktreeUsed.value >= params.worktreeGate.limit) continue;
        }
        /*
        FNXC:PumpGuardOwnership 2026-11-13-08:35 (RUFU-593) Design lock C — the four mutation seams.
        Each is re-proved against the live registration, and each unwinds EXACTLY what its attempt has
        already taken, so a drain that was evicted (or that abandoned itself on a timed-out read) while
        it was computing is provably incapable of taking a host slot, reserving project capacity,
        registering a pre-held executor slot, or handing work to a lane. The `abandoned` flag plus the
        identity-checked delete would only have governed the map entry; the checks below are what
        actually disarm the body.
        */
        if (!this.drainIsOwned(record)) return undefined;
        const acquiredHostSlot = hasReservableHostSlot
          ? params.semaphore!.tryAcquire()
          : true;
        // The host semaphore is exhausted for everyone, not just this candidate:
        // trying younger candidates cannot succeed, so stop rather than spin.
        if (!acquiredHostSlot) return undefined;
        if (!this.drainIsOwned(record)) {
          // Only the host slot exists to unwind here — no reservation and no pre-held registration yet.
          if (hasReservableHostSlot) params.semaphore?.release();
          return undefined;
        }
        // The project reservation is independent of the optional host semaphore.
        // It bridges every lane's dispatch-to-persist gap, including runtimes
        // where the cross-project semaphore is intentionally absent.
        this.reserve(params.projectId, winner.taskId, winner.consumesWorktree);
        /*
        FNXC:ConcurrencyAdmission 2026-07-26-10:35:
        Unwind EXACTLY what this attempt took. Two ways a naive `semaphore.release()` corrupts
        accounting once declines are routine rather than pass-ending:

        1. Compatibility shims without `tryAcquire` never acquire a slot and never get a reservation,
           so releasing returns capacity nobody held — `returnSlot` decrements `_active` and drains a
           waiter regardless. N decliners would free N phantom slots.
        2. `winner.reserve?.()` is `registerPreHeldExecutorSlot` for the triage and scheduler lanes.
           Releasing the semaphore without dropping that registration leaves the id in the global
           pre-held set with no backing acquire; the next pass's `takePreHeldExecutorSlot` then runs a
           full top-level session without acquiring a slot and releases one it never held, leaving
           `_active` permanently below the live agent count and the cap silently breached.
        `dropPreHeldExecutorSlot` performs releaseReservation + release itself, but no-ops when
        nothing was registered (the merge lane declines without reserving), so that case still needs
        the explicit unwind.
        */
        const releaseAttempt = () => {
          dropPreHeldExecutorSlot(winner.taskId);
          this.releaseReservation(winner.taskId);
          if (hasReservableHostSlot) params.semaphore?.release();
        };
        try {
          if (!this.drainIsOwned(record)) {
            releaseAttempt();
            return undefined;
          }
          winner.reserve?.();
          if (!this.drainIsOwned(record)) {
            releaseAttempt();
            return undefined;
          }
          /*
          FNXC:PumpGuardOwnership 2026-11-13-08:35 (RUFU-593) Design lock B: from here the drain is in
          its `start` phase and is NOT evictable, and `winner.start()` is deliberately NOT wrapped in a
          deadline — it may already have accepted the handoff, and unwinding an accepted handoff is worse
          than waiting for a slow one. A caller parked behind this drain is released by the bound as
          "no admission this call", never by force.
          */
          this.setDrainPhase(record, "start");
          const accepted = await winner.start();
          if (accepted === false) {
            releaseAttempt();
            continue;
          }
          return winner.taskId;
        } catch (error) {
          releaseAttempt();
          throw error;
        }
      }
      return undefined;
    } finally {
      this.endDrain(record);
    }
  }
}

/** Shared coordinator instance used by lane polls in this engine process. */
export const projectAdmissionCoordinator = new ProjectAdmissionCoordinator();

/** A waiter entry that tracks both the priority and the resolve callback. */
interface PriorityWaiter {
  priority: number;
  resolve: () => void;
  /** Optional reject for abortable acquires — not used by the priority drain path. */
  reject?: (err: Error) => void;
}

export const IDLE_SEMAPHORE_LEAK_REPAIR_MS = 5_000;

/**
 * FNXC:GlobalConcurrencyControls 2026-07-16-00:00:
 * Repair window for the NON-idle stale-excess case (semaphore holds more slots
 * than persisted running tasks + caller in-flight sessions while some agent
 * work is still persisted-running). Deliberately much longer than the idle
 * window: nested helper agents ({@link AgentSemaphore.runNested}) legitimately
 * push `activeCount` above the persisted top-level count for the duration of a
 * nested run, so an excess must persist far longer than any plausible nested
 * session before it is treated as leaked. A real leak (observed in production:
 * slots pinned at the limit for days with planning=0/processing=0 while a few
 * zombie in-progress rows kept the idle valve from ever firing) survives this
 * window trivially; a live nested reviewer does not.
 */
/*
FNXC:GlobalConcurrencyControls 2026-07-26-11:15:
Deliberately still 600_000 after an attempt to lower it to 180_000 was reverted under review.
Motivation for the attempt: an operator-visible "Queued to plan" stall (FN-8600, 2026-07-26) lasted
~7 minutes, i.e. INSIDE this window, so the valve could not have fired even if leaked capacity was
the cause. Why it was reverted: nested runs -- the holders the original 600s was justified by -- are
already excluded from the reclaim floor (`reclaimFloor = bound + nestedActive`), so shortening the
window does not trade against them. What the window actually protects is a legitimate TOP-LEVEL
holder that `isRunningAgentTask` does not count: `runWithMergeAdmission` holds its slot for the whole
merge body (AI arbitration, post-merge audit, recovery dispatch, configured verification), including
the moments that park the row `paused`/`failed` or finalize it `done` -- all states that predicate
treats as not-running -- while neither lane's `inFlightCount` knows about a merge-lane slot. Inside a
shorter window the valve would reconcile that live slot away, `_drain()` would admit a replacement
over the cap, and the original body's later release would push `_active` permanently BELOW the true
live count (returnSlot clamps at 0 and never corrects upward) -- trading a bounded, visible stall for
an unbounded silent cap breach. Lower this only with measured evidence (the existing "recovered stale
semaphore active count X -> Y" warn gives the excess-duration distribution), or after merge-lane holds
are added to `inFlightCount` so a merge body can never look like leaked excess.
*/
export const STALE_SEMAPHORE_EXCESS_REPAIR_MS = 600_000;

function createAbortError(): Error {
  if (typeof DOMException === "function") {
    try {
      return new DOMException("The operation was aborted", "AbortError");
    } catch {
      // fall through
    }
  }
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

/*
FNXC:GlobalConcurrencyControls 2026-07-14-18:30:
Operators reported live running-agent counts above the global concurrency cap (e.g. 5 running with cap 4). Live utilization counts every top-level slot holder (in-progress, planning triage, active in-review), but the scheduler only preflighted capacity and acquired the shared semaphore later inside the executor — so a card could sit in-progress (and count as running) while triage still saw free semaphore slots and filled the rest of the cap. Pre-held executor slots close that gap: tryAcquire before todo→in-progress, keep the slot until the executor/graph run claims and releases it, and admit triage against max(semaphore.activeCount, live running count).

FNXC:GlobalConcurrencyControls 2026-07-15-03:50:
The semaphore claim and project-admission handoff are tracked separately. A
runtime without the optional host semaphore still needs the admission handoff
to bridge selection until its task row becomes canonically live.
*/
const preHeldExecutorSlots = new Set<string>();
const preHeldAdmissionReservations = new Set<string>();

/**
 * Register a project-admission handoff and, when present, its host semaphore slot.
 */
export function registerPreHeldExecutorSlot(taskId: string, semaphoreHeld = true): void {
  preHeldAdmissionReservations.add(taskId);
  if (semaphoreHeld) preHeldExecutorSlots.add(taskId);
}

/**
 * Transfer ownership of a pre-held executor slot to the caller.
 * Returns true when a slot was registered; the caller MUST release the underlying semaphore in its finally path.
 */
export function takePreHeldExecutorSlot(taskId: string, retainAdmissionReservation = false): boolean {
  const taken = preHeldExecutorSlots.delete(taskId);
  if (!retainAdmissionReservation) releasePreHeldAdmissionReservation(taskId);
  return taken;
}

/** Release only the project-admission bridge while retaining any host semaphore claim. */
export function releasePreHeldAdmissionReservation(taskId: string): void {
  if (preHeldAdmissionReservations.delete(taskId)) projectAdmissionCoordinator.releaseReservation(taskId);
}

/*
FNXC:CapacityModel 2026-07-29-13:20 (drop the cross-project cap — pre-held slots):
Drop a pre-held slot without transferring ownership (failed reserve / cancelled
dispatch).

The `semaphore` parameter is GONE. These slots are DUAL-PURPOSE — a cross-project
semaphore slot AND the FN-8453 per-project coordinator reservation — and only the
first half is deleted. All 16 production call sites passed `this.options.semaphore`,
which nothing wires any more, so the release was a no-op on an always-undefined
value: an optional parameter that reads as if it does something.

The coordinator reservation is the half that MATTERS and stays: every rejection path
funnels through this helper so an early scheduler/triage return cannot permanently
consume a project slot (FNXC:ConcurrencyAdmission 2026-08-03-06:41).

Sites that still hold a semaphore reference release it EXPLICITLY next to their
drop, so behaviour is unchanged for any caller that supplies one.
*/
export function dropPreHeldExecutorSlot(taskId: string): boolean {
  /*
  FNXC:CapacityModel 2026-07-29-17:10 (PR #2574 review — greptile P1, double release):
  RETURNS whether a registration was actually dropped, because callers that own a
  semaphore reference must release it ONLY when this did something.

  The original two-argument form released the semaphore INSIDE this guard, so a call
  after a successful `takePreHeldExecutorSlot` was "intentionally a no-op" — the
  transferred slot belongs to the lane, which releases it via `semaphore.run`.
  Hoisting the release to the call site unconditionally broke that: it released a
  slot this call never held, INFLATING capacity — the opposite of the leak the
  cleanup was guarding against.
  */
  const heldSemaphore = preHeldExecutorSlots.delete(taskId);
  if (preHeldAdmissionReservations.delete(taskId)) projectAdmissionCoordinator.releaseReservation(taskId);
  return heldSemaphore;
}

/** Test/helper: whether a task currently has an unclaimed pre-held executor slot. */
export function hasPreHeldExecutorSlot(taskId: string): boolean {
  return preHeldExecutorSlots.has(taskId);
}

/** Test helper: clear all pre-held registrations without releasing semaphore slots. */
export function clearPreHeldExecutorSlotsForTests(): void {
  preHeldExecutorSlots.clear();
  preHeldAdmissionReservations.clear();
}

/** Test-only read seam for asserting no pre-held executor handoffs survive teardown. */
export function getPreHeldExecutorSlotsForTests(): string[] {
  return [...preHeldExecutorSlots].sort();
}

/**
 * FNXC:GlobalConcurrencyControls 2026-06-27-00:00:
 * Persisted semaphore repair must use the same top-level slot predicate as dashboard and CLI live counts, including active in-review agents, so read-layer utilization and engine recovery cannot drift.
 */
export function persistedTopLevelAgentSlots(tasks: Task[]): number {
  return countRunningAgentTasks(tasks);
}

/**
 * Store-backed claim counts must enrich workflow traits before using the pure
 * predicate; raw `persistedTopLevelAgentSlots` remains for pre-enriched tests
 * and callers that cannot resolve an IR.
 */
/*
FNXC:WorktreeCapacity 2026-08-01-04:38:
Expose the ids behind the canonical live-task count so capacity diagnostics and arithmetic use the
same enriched predicate as the dashboard. Retained worktree metadata is deliberately not an input.
*/
/*
FNXC:CapacitySlotLeak 2026-09-19-04:07:
Store-backed capacity is the only place that can prove a planning claim is real, so the proof travels
with the shape. `status:"planning"` is durable and outlives its planner; `isPlanningLive` asks the
process-wide registry (every TriageProcessor registers a probe in its constructor) whether a planner
session for that task is actually running here. Without this, an orphaned planning row pinned every
project slot and planning starved itself ("um card sem sessão viva não pode segurar vaga de capacidade";
`isRunningAgentTask` in @fusion/core carries the full report). Removal is still owned by the durable
`status` repair (`sweepStalePlanningStatuses`); this seam only stops a stale row from claiming capacity.

Scope is deliberate: this is the enriched, store-backed path used by every engine capacity consumer
(triage admission, the executor spawn tool, the scheduler's worktree gate, holder diagnostics). The
synchronous semaphore leak valve and the display counts stay on the flag-less fallback.
*/
/*
FNXC:CapacitySlotCost 2026-10-16-20:50 (RUFU-698 Step 2):
A scheduler pass derives the SAME capacity facts from the SAME board many times: the agent dimension and
the worktree dimension each fan out over every row, and until now each fan-out built a fresh
IR/selection cache, so nothing was reused even between two dimensions of one derivation. Measured on a
250-card board, one extra candidate reaching the admission gate cost 250 more selection reads (997 →
1 247; 4 001 → 5 002 at 1 000 cards), which is how `slot` reached 13.7 s of a 30 038 ms sweep while
`released=0`.

The caches are caller-owned and PASS-scoped on purpose — a workflow selection write invalidates lane
state, so the next pass must observe it (RUFU-073). This is a per-pass reuse seam, never a memo that
outlives a pass.
*/
export interface CapacityEnrichmentCaches {
  /** Keyed by workflow id; sharing it collapses the per-row IR resolution to one read per workflow. */
  irCache?: Map<string, WorkflowIr>;
  /** Keyed by task id; the caller's pass cache, so enrichment reuses the selection the sweep already read. */
  selectionCache?: WorkflowSelectionCache;
}

async function enrichedTopLevelAgentTasksFromStore(
  store: WorkflowIrResolverStore,
  tasks: Task[],
  caches?: CapacityEnrichmentCaches,
  emptinessProof?: CapacityEmptinessProof,
) {
  const irCache = caches?.irCache ?? new Map();
  /*
  FNXC:WorkflowSelectionBatching 2026-11-06-20:42 (RUFU-871):
  This loop resolved one workflow selection PER CARD, so a capacity sweep over a board cost one SELECT per
  row per sweep: the read-attribution seam measured 63,210 `workflowSelection` reads in a 5-minute window on
  a board with zero running cards, and the resolver's own memo counters showed the uncached branch taking
  only ~28 % of them — the rest came from callers that DO own a pass cache and therefore correctly refuse to
  reuse across passes. A pass cache is the right contract; the defect was only that filling it one card at a
  time costs N queries instead of one. `prefetchWorkflowSelections` fills the SAME caller-owned cache in one
  batched read, so the per-pass invalidation contract is untouched and the resolution loop now hits a warm
  cache for every card.

  When the caller supplied no cache the local one lives exactly this long — one pass — which is the same
  lifetime it had when each card read its own selection, just one query instead of N.
  */
  const selectionCache: WorkflowSelectionCache = caches?.selectionCache ?? new Map();
  if (tasks.length > 1) {
    await prefetchWorkflowSelections(store, tasks.map((task) => task.id), selectionCache);
  }
  const enriched = await Promise.all(tasks.map(async (task) => {
    const ir = await resolveWorkflowIrForTask(store, task.id, irCache, selectionCache);
    return { ...enrichRunningAgentTaskShape(task, ir), planningIsLive: isPlanningClaimLive(task.id) };
  }));
  /*
  FNXC:ExternalBlock 2026-10-19-20:28 (RUFU-374):
  The external-block arm of `isRunningAgentTask` releases its `maxConcurrent` slot on this flag
  alone, so this store-backed layer is the only one allowed to conclude "checkout-free" — a hydrated
  row can tell "no checkout" from "column not fetched", a serialized board row cannot.
  Candidates narrow to blocked cards: no other arm of the predicate reads the flag, so an unblocked
  card would pay for a prover verdict it cannot use.
  */
  const provenEmpty = await provenCheckoutFreeTaskIds(
    enriched.filter((task) => isTaskExternallyBlocked(task)),
    emptinessProof,
  );
  if (provenEmpty.size === 0) return enriched;
  return enriched.map((task) => (provenEmpty.has(task.id) ? { ...task, checkoutProvenEmpty: true } : task));
}

/**
 * One running-agent holder and the arm(s) of the predicate that hold it.
 *
 * FNXC:CapacityModel 2026-11-28-09:45 (RUFU-616 Step 6):
 * The board could already answer HOW MANY slots were claimed but not WHO held them or WHY, so a
 * saturated `running-agent cap` was reported as a number that matched nothing running. The arms come
 * straight from `runningAgentTaskHoldReasons` -- the same ladder the count is a projection over -- so
 * the reason a row names can never disagree with the count that admitted it. A holder can carry more
 * than one arm; the projection that only wants ids drops the list.
 */
export interface AgentTaskHold {
  taskId: string;
  arms: readonly RunningAgentHoldReason[];
}

/** Holder ids plus their holding arms, derived in the SAME enrichment pass as the count. */
export async function persistedTopLevelAgentTaskHoldsFromStore(
  store: WorkflowIrResolverStore,
  tasks: Task[],
  caches?: CapacityEnrichmentCaches,
  emptinessProof?: CapacityEmptinessProof,
): Promise<AgentTaskHold[]> {
  const enriched = await enrichedTopLevelAgentTasksFromStore(store, tasks, caches, emptinessProof);
  const holds: AgentTaskHold[] = [];
  for (const task of enriched) {
    const arms = runningAgentTaskHoldReasons(task);
    if (arms.length > 0) holds.push({ taskId: task.id, arms });
  }
  return holds;
}

export async function persistedTopLevelAgentTaskIdsFromStore(
  store: WorkflowIrResolverStore,
  tasks: Task[],
  caches?: CapacityEnrichmentCaches,
  emptinessProof?: CapacityEmptinessProof,
): Promise<string[]> {
  /*
  FNXC:CapacityModel 2026-11-28-09:45 (RUFU-616 Step 6): now the id PROJECTION of the holds derivation
  rather than a second walk over the board. `isRunningAgentTask` was already a projection over
  `runningAgentTaskHoldReasons` (RUFU-616 Step 3), so the two paths could not disagree in verdict -- but
  they could disagree in READ COUNT, which is the thing this card's measurement says a saturated host
  cannot afford. One enrichment pass, one classification, two shapes.
  */
  const holds = await persistedTopLevelAgentTaskHoldsFromStore(store, tasks, caches, emptinessProof);
  return holds.map((hold) => hold.taskId);
}

/**
 * The ids/counts-only arm census an audit row reports: how many holders each arm of the running-agent
 * predicate is holding. A holder carrying two arms contributes to both, so the values can sum above the
 * holder count -- that is the point, one card can be pinned by two independent reasons. The key space is
 * the closed `RunningAgentHoldReason` enum, so the object is bounded by construction and needs no cap.
 */
export function countAgentHoldArms(holds: readonly AgentTaskHold[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const hold of holds) {
    for (const arm of hold.arms) counts[arm] = (counts[arm] ?? 0) + 1;
  }
  return counts;
}

/** Trait-aware execution-worktree holders, including WIP tasks in the acquire/persist window. */
/*
FNXC:OverlapScheduling 2026-09-09-00:40 (RUFU-200):
`emptinessProof` is OPTIONAL and fail-closed: absent, the count is byte-for-byte its pre-RUFU-200
self (retained path ⇒ holder), which is what keeps every legacy caller and fixture on today's
behavior. When supplied, exactly one batched `proveDormantCheckoutEmptiness` fan-out runs — over the
cards the path-based pass already called holders — so the git I/O is bounded by the holder set, never
by the board size, and it reuses the ONE registry-shared prover (same TTL cache, same in-flight dedupe)
as the scheduler's dormant-lease classification. The two-pass shape keeps git out of the per-row loop
and out of cards that cannot change answer: terminal, paused, and checkout-free cards never touch git.
Without this, the phantom holder RUFU-198 consumed one of the operator's `maxWorktrees` slots forever
(the readout reported 3/4 for cards sitting in `todo`) while protecting nothing on disk.

FNXC:ExternalBlock 2026-10-19-20:28 (RUFU-374):
Renamed from `WorktreeHolderEmptinessProof` — the SAME proof now answers the agent dimension's
external-block question too, so the type is capacity-wide. A caller constructs it ONCE per
evaluation and hands that one object to every holder calculation in the pass (the scheduler's claim
snapshot, triage's throttle/holder/fresh-claim reads, merge and continuation admission, the spawn
gate). The registry keys the prover per `rootDir` and dedupes by (path, baseRef), so the two
dimensions cannot reach different verdicts for one card, and one shared object cannot fan out the
same `git status` twice.
*/
export interface CapacityEmptinessProof {
  rootDir: string | (() => string);
  settings: IntegrationBranchSettings;
  /** Injectable for tests and for a caller that already holds a prover instance; defaults to the registry. */
  prover?: CheckoutEmptinessProver;
}

/*
FNXC:ExternalBlock 2026-10-19-20:28 (RUFU-374) / FNXC:OverlapScheduling 2026-09-09-00:40 (RUFU-200):
The single spelling of "this card's checkout protects nothing", shared by BOTH capacity dimensions.
Callers pass ONLY the cards whose answer depends on the proof — worktree holders on one side,
externally blocked cards on the other — so the fan-out stays bounded by the rare card, never by the
board.

Two proofs release a card, in escalating cost:
1. It retains no `worktree` / `workspaceWorktrees` path at all. Concluding that is safe ONLY here,
   in the store-backed layer that received hydrated rows; the pure predicate in `@fusion/core` must
   never read those fields, because a serialized board row cannot distinguish "no checkout" from
   "the column was not fetched".
2. It retains paths and git proved every one of them clean AND zero commits ahead of its base.

Everything else keeps the card holding: a missing verdict map, a missing entry, `unknown`,
`occupied`, an absent prover, an unresolvable base ref, or a prover that throws. The `catch` is not
decoration — capacity admission sits on this call path, so a rejected proof must degrade to the
historical conservative count rather than crash admission or release unmerged work.
*/
async function provenCheckoutFreeTaskIds(
  candidates: readonly Task[],
  proof?: CapacityEmptinessProof,
): Promise<Set<string>> {
  const proven = new Set<string>();
  if (!proof || candidates.length === 0) return proven;
  const needGit: Task[] = [];
  for (const task of candidates) {
    if (taskHoldsUnmergedCheckout(task)) needGit.push(task);
    else proven.add(task.id);
  }
  if (needGit.length === 0) return proven;
  try {
    /*
    FNXC:EmptinessCadence 2026-12-11-15:26 (RUFU-487):
    Capacity is a `dispatch` ask: the short 10 s bound, never the dormant long window. One fan-out
    serves BOTH capacity dimensions (worktree holders and externally blocked cards) through the one
    shared proof object, so the two dimensions cannot reach different verdicts for one card.
    */
    const emptinessByTaskId = await proveDormantCheckoutEmptiness({ ...proof, candidates: needGit, freshnessClass: "dispatch" });
    for (const task of needGit) {
      /* Fail-closed: no verdict map for the card, or any retained entry not proven `empty`, keeps
         it a holder. Only a full clean-and-behind proof across every retained repository releases. */
      const verdicts = emptinessByTaskId.get(task.id);
      if (verdicts && !taskHoldsUnmergedCheckout(task, verdicts)) proven.add(task.id);
    }
  } catch {
    // Fail-closed: nobody is downgraded; every candidate keeps its slot.
  }
  return proven;
}

export async function persistedWorktreeHolderTaskIdsFromStore(
  store: WorkflowIrResolverStore,
  tasks: Task[],
  emptinessProof?: CapacityEmptinessProof,
  caches?: CapacityEnrichmentCaches,
): Promise<string[]> {
  const enriched = await enrichedTopLevelAgentTasksFromStore(store, tasks, caches, emptinessProof);
  /* The blocked-card proof inside enrichment is disjoint from this candidate set by construction:
     the freeze sets `paused`, and a paused card is never a worktree holder — so the shared prover
     still sees each card at most once per pass.

  FNXC:CapacityModel 2026-10-19-23:44 (RUFU-374 code-review finding 2):
  Read this stamp narrowly. `provenCheckoutFreeTaskIds` answers "retains nothing protectable", which
  a running WIP card with no retained path satisfies WITHOUT any git call (proof 1 is the hydrated
  row itself). `isWorktreeCapacityHolder` consults `checkoutProvenEmpty` only inside its retained-path
  clause, so such a liveness holder keeps holding and the flag is inert for it today.

  The stamp is also confined to this callback: the stamped copy is never returned, so it cannot reach
  the agent dimension — that one marks only ids `isTaskExternallyBlocked` selected, inside
  `enrichedTopLevelAgentTasksFromStore`. RUFU-374 made the flag two-dimensional, so do not read it as
  "git ran for this card" or "safe to release this card": either reading widens a predicate into a
  fail-open on a card that was never git-proven. Narrow the stamp to git-proven cards first.
  */
  const provenEmptyTaskIds = await provenCheckoutFreeTaskIds(
    enriched.filter((task) => isWorktreeCapacityHolder(task)),
    emptinessProof,
  );
  const ids: string[] = [];
  for (const task of enriched) {
    if (isWorktreeCapacityHolder(provenEmptyTaskIds.has(task.id) ? { ...task, checkoutProvenEmpty: true } : task)) {
      ids.push(task.id);
    }
  }
  return ids;
}

export async function persistedTopLevelAgentSlotsFromStore(
  store: WorkflowIrResolverStore,
  tasks: Task[],
  caches?: CapacityEnrichmentCaches,
  emptinessProof?: CapacityEmptinessProof,
): Promise<number> {
  return countRunningAgentTasks(await enrichedTopLevelAgentTasksFromStore(store, tasks, caches, emptinessProof));
}

/**
 * FNXC:GlobalConcurrencyControls 2026-07-14-18:30:
 * Admission control for new top-level agents must use the same running-agent predicate the dashboard shows next to the global/project caps. Prefer the larger of live task-based holders and in-memory semaphore activeCount so neither under-counts the other during the brief window between column/status writes and acquire/release.
 */
export function computeTopLevelConcurrencyClaimed(params: {
  tasks: readonly Task[];
  /**
   * Retained for compatibility but intentionally excluded from this
   * project-local claim. The host semaphore is a separate process-wide gate.
   */
  semaphoreActiveCount?: number;
  /** specifyTask calls that have entered `processing` but not yet written status:"planning". */
  pendingSpecifyCount?: number;
}): number {
  const persisted = countRunningAgentTasks(params.tasks);
  const pending = Math.max(0, Math.floor(params.pendingSpecifyCount ?? 0));
  return persisted + pending;
}

/**
 * Store-backed production counterpart to {@link computeTopLevelConcurrencyClaimed}.
 *
 * FNXC:ConcurrencyAdmission 2026-08-03-12:00:
 * FN-8453 forbids admission from raw task rows whenever workflow IR is available:
 * custom Complete columns can retain stale session metadata, so each live row
 * must be trait-enriched before it is allowed to occupy a top-level capacity slot.
 */
export async function computeTopLevelConcurrencyClaimedFromStore(params: {
  store: WorkflowIrResolverStore;
  tasks: Task[];
  /** Host semaphore activity must never consume this project's capacity. */
  semaphoreActiveCount?: number;
  pendingSpecifyCount?: number;
  /** FNXC:ExternalBlock 2026-10-19-20:28 (RUFU-374): optional and fail-closed — see `CapacityEmptinessProof`. */
  emptinessProof?: CapacityEmptinessProof;
  /** Pass-scoped IR/selection reuse, so one admission pass resolves each workflow at most once. */
  caches?: CapacityEnrichmentCaches;
}): Promise<number> {
  const persisted = await persistedTopLevelAgentSlotsFromStore(params.store, params.tasks, params.caches, params.emptinessProof);
  const pending = Math.max(0, Math.floor(params.pendingSpecifyCount ?? 0));
  return persisted + pending;
}

export interface IdleSemaphoreLeakRecoveryResult {
  candidateSinceMs: number | null;
  reconciliation?: { before: number; after: number; changed: boolean };
}

/*
FNXC:GlobalConcurrencyControls 2026-07-16-00:00:
Generalized from the idle-only valve. The previous guard (`persistedActive !== 0
|| inFlightCount > 0` → reset) meant leaked slots were only ever reclaimed when
the WHOLE system quiesced. In production a handful of zombie in-progress rows
kept `persistedActive` nonzero indefinitely, so slots leaked by abnormal agent
teardown accumulated until `activeCount` pinned the limit — the engine then sat
fully idle ("Hold release … no reservable slot" on every sweep, planning=0,
processing=0, merge queue growing) until a process restart. The valve now
clamps `activeCount` down to the persisted+in-flight bound whenever the
semaphore over-holds CONTINUOUSLY for the repair window: the strict idle case
keeps its fast 5s window (same behavior as before), while the non-idle case
uses the conservative {@link STALE_SEMAPHORE_EXCESS_REPAIR_MS} so legitimate
nested-agent overshoot is never touched. `reconcileActiveCount` only lowers
the count, and the candidate timestamp resets the moment the excess clears.
*/
export function recoverIdleSemaphoreLeakCandidate(params: {
  semaphore: AgentSemaphore | undefined;
  tasks: Task[];
  candidateSinceMs: number | null;
  inFlightCount?: number;
  nowMs?: number;
  repairAfterMs?: number;
  /** Override for the non-idle stale-excess window (tests). */
  staleExcessRepairAfterMs?: number;
}): IdleSemaphoreLeakRecoveryResult {
  const {
    semaphore,
    tasks,
    candidateSinceMs,
    inFlightCount = 0,
    nowMs = Date.now(),
    repairAfterMs = IDLE_SEMAPHORE_LEAK_REPAIR_MS,
    staleExcessRepairAfterMs = STALE_SEMAPHORE_EXCESS_REPAIR_MS,
  } = params;

  if (!semaphore) return { candidateSinceMs: null };

  /*
  FNXC:WorkflowResolvedColumns 2026-07-31-14:30 (FLAGGED, NOT FIXED — the last raw caller of the running-agent predicate):
  `persistedTopLevelAgentSlots` takes RAW tasks, so `live-agent-count.ts`'s trait fields are undefined here
  and its predicates fall back to the legacy ids (`in-progress` for wip, `done`/`archived` for terminal).

  Traced every caller of that predicate before writing this: the live ADMISSION paths
  (`executor.ts` fn_spawn_agent, `project-engine.ts`) both use
  `computeTopLevelConcurrencyClaimedFromStore`, which enriches, and
  `workflow-agent-count-live-e2e.pg.test.ts` pins that number end to end. `computeTopLevelConcurrencyClaimed`
  (raw) has no production caller at all. THIS is the one live path left that does not enrich.

  CONSEQUENCE on a renamed board: cards in a renamed wip lane are not counted, so `persistedActive` and
  therefore `bound` are too low, and the continuous-excess timer below can see phantom excess and reclaim a
  semaphore slot that is legitimately held. That is the same class of harm the FN-7017 note directly below
  guards against for nested helper agents, arriving through the vocabulary door instead.

  NOT FIXED HERE, deliberately. `persistedTopLevelAgentSlotsFromStore` is the enriching variant and it is
  ASYNC; this is a synchronous leak-RECOVERY path, so adopting it changes the signature of a capacity repair
  routine whose failure mode is reclaiming live work. That is a behaviour change in the capacity subsystem,
  not a vocabulary conversion, and it wants an owner who can decide whether recovery should be able to await
  a store read at all — the alternative being to pass pre-enriched tasks in from the caller.
  */
  const persistedActive = persistedTopLevelAgentSlots(tasks);
  const bound = persistedActive + Math.max(0, Math.floor(inFlightCount));
  /*
  FNXC:GlobalConcurrencyControls 2026-07-17-00:00:
  Exclude live nested helper-agent slots from the reclaimable excess (and from
  the reconcile target). Nested runs legitimately hold slots above `bound`, so
  counting them as excess would let a leaked slot's continuous-excess timer
  reclaim a nested slot that only just started — reconciling away live work and
  admitting an extra session (Greptile PR #2265, "Candidate Outlives Slot
  Ownership"). With nested excluded, `excess` reflects only slots the semaphore
  holds beyond persisted top-level work + caller in-flight + live nested runs —
  i.e. genuinely leaked slots — and the reclaim floor keeps nested runs intact.
  */
  const nestedActive = Math.max(0, semaphore.nestedActiveCount);
  const reclaimFloor = bound + nestedActive;
  const excess = semaphore.activeCount - reclaimFloor;
  if (excess <= 0) {
    return { candidateSinceMs: null };
  }

  if (candidateSinceMs === null) {
    return { candidateSinceMs: nowMs };
  }

  // The strict-idle case (no persisted + no in-flight top-level work) keeps the
  // fast idle window; any live top-level work uses the conservative stale window.
  const windowMs = bound === 0 ? repairAfterMs : staleExcessRepairAfterMs;
  if (nowMs - candidateSinceMs < windowMs) {
    return { candidateSinceMs };
  }

  return {
    candidateSinceMs: null,
    reconciliation: semaphore.reconcileActiveCount(reclaimFloor),
  };
}

/**
 * A concurrency semaphore that gates all agentic activities (triage specification,
 * task execution, and merge operations) behind a shared slot limit.
 *
 * The semaphore ensures that the total number of concurrently running
 * **top-level** AI agents never exceeds `maxConcurrent`, regardless of which
 * subsystem spawned them. Nested helper agents (reviewers spawned from
 * inside a parent's tool call) are admitted via {@link runNested} without
 * entering the wait queue: they bump `activeCount` for honest observability
 * and respect the parent's slot, but can transiently push the count above
 * the configured limit. This is intentional — see {@link runNested} for the
 * fairness/deadlock rationale.
 *
 * **Priority-based draining:** When a slot becomes available and multiple agents
 * are waiting, the waiter with the highest `priority` value is served first.
 * Among waiters with the same priority, FIFO order is preserved. The built-in
 * priority constants are:
 *
 * - {@link PRIORITY_MERGE} (`2`) — merge agents (highest)
 * - {@link PRIORITY_EXECUTE} (`1`) — execution agents
 * - {@link PRIORITY_SPECIFY} (`0`) — specification/triage agents (lowest, default)
 *
 * The limit is read dynamically at `acquire()` time via a getter callback, so
 * live changes to `settings.maxConcurrent` take effect on the next acquire
 * without restarting the engine. Reducing the limit below the current
 * `activeCount` does not evict running agents — it simply blocks new acquires
 * until enough releases bring the active count below the new limit.
 *
 * @example
 * ```ts
 * const sem = new AgentSemaphore(() => store.getSettings().then(s => s.maxConcurrent));
 * await sem.run(async () => {
 *   // at most maxConcurrent agents run this block concurrently
 * }, PRIORITY_EXECUTE);
 * ```
 */
export class AgentSemaphore {
  private _active = 0;
  /**
   * FNXC:GlobalConcurrencyControls 2026-07-17-00:00:
   * Count of slots currently held by nested helper agents ({@link runNested}).
   * Nested runs legitimately push `_active` above the persisted top-level bound,
   * so stale-semaphore recovery must exclude them from the reclaimable excess —
   * otherwise a leaked slot's repair-window timer (continuous positive excess)
   * could reclaim a live nested slot that only just started (Greptile PR #2265,
   * "Candidate Outlives Slot Ownership"). Tracked separately from `_active` so
   * recovery can compute `active - (bound + nested)` = truly-leaked excess only.
   */
  private _nestedActive = 0;
  private _waiters: PriorityWaiter[] = [];
  private _getLimit: () => number;
  private _excessReleaseWarned = false;

  /**
   * @param limit - Either a static number or a getter that returns the current
   *   `maxConcurrent` value. When a getter is provided the limit is re-read on
   *   every `acquire()` call, allowing live setting changes.
   */
  constructor(limit: number | (() => number)) {
    this._getLimit = typeof limit === "function" ? limit : () => limit;
  }

  /** Number of slots currently held by running agents. */
  get activeCount(): number {
    return Math.max(0, this._active);
  }

  /**
   * Number of slots currently held by nested helper agents ({@link runNested}).
   * Clamped into `[0, activeCount]` so it can never over-report the legitimate
   * overshoot that stale-semaphore recovery excludes from reclaimable excess.
   */
  get nestedActiveCount(): number {
    return Math.max(0, Math.min(this._nestedActive, this._active));
  }

  /** Number of callers currently queued for a semaphore slot. */
  get waitingCount(): number {
    return this._waiters.length;
  }

  /** Snapshot of current semaphore pressure for diagnostics. */
  snapshot(): { activeCount: number; waitingCount: number; availableCount: number; limit: number } {
    return {
      activeCount: this.activeCount,
      waitingCount: this.waitingCount,
      availableCount: this.availableCount,
      limit: this.limit,
    };
  }

  /**
   * Clamp stale active-slot accounting to a persisted upper bound.
   *
   * This is a recovery valve for crash/abort paths where the task/session that
   * acquired a slot is gone but the in-memory semaphore did not observe its
   * normal `finally` release. The caller owns the persisted-state judgment.
   */
  reconcileActiveCount(maxActive: number): { before: number; after: number; changed: boolean } {
    const bounded = Math.max(0, Math.floor(maxActive));
    const before = this._active;
    if (before > bounded) {
      this._active = bounded;
      this._drain();
    }
    return { before, after: this._active, changed: before !== this._active };
  }

  /** Number of slots available for immediate acquisition. May be 0 or negative
   *  if the limit was reduced below the current active count.
   *  Returns 0 when the limit is not a valid positive number (defensive guard). */
  get availableCount(): number {
    const limit = this._getLimit();
    if (!Number.isFinite(limit) || limit <= 0) return 0;
    return Math.max(0, limit - this._active);
  }

  /** Current concurrency limit.
   *  Returns a minimum of 1 to prevent indefinite blocking. */
  get limit(): number {
    const limit = this._getLimit();
    if (!Number.isFinite(limit) || limit <= 0) return 1;
    return limit;
  }

  /**
   * Acquire a slot. Resolves immediately if a slot is available, otherwise
   * queues the caller and resolves when a slot is released.
   *
   * When multiple callers are waiting, the highest-priority waiter is served
   * first. Among waiters with equal priority, FIFO order is preserved.
   *
   * @param priority - Numeric priority (higher = served first). Defaults to `0`
   *   ({@link PRIORITY_SPECIFY}). Use {@link PRIORITY_MERGE} (`2`) for merge
   *   agents and {@link PRIORITY_EXECUTE} (`1`) for execution agents.
   * @param signal - Optional AbortSignal. When aborted while queued, the waiter
   *   is removed and the promise rejects with an AbortError so cancelled
   *   verification/merge work does not block the queue forever.
   */
  acquire(priority: number = 0, signal?: AbortSignal): Promise<void> {
    const limit = this.limit; // Uses the guarded getter (returns min 1)
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }
    if (this._active < limit) {
      this._active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const waiter: PriorityWaiter = {
        priority,
        resolve: () => {
          if (settled) return;
          settled = true;
          cleanup();
          this._active++;
          resolve();
        },
        reject: (err: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      };
      const onAbort = () => {
        const idx = this._waiters.indexOf(waiter);
        if (idx >= 0) this._waiters.splice(idx, 1);
        waiter.reject?.(createAbortError());
      };
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this._waiters.push(waiter);
    });
  }

  /**
   * Synchronously reserve a slot if one is immediately available, without
   * queuing. Returns true (and bumps `activeCount`) when a slot was taken,
   * false when the semaphore is full. Used by the U6 hold/release sweep's
   * reservation-first ordering (KTD-10): reserve worktree + semaphore BEFORE
   * issuing a release move, and {@link release} the reservation if the move
   * rejects on capacity. Unlike {@link acquire} it never enqueues a waiter.
   */
  tryAcquire(): boolean {
    if (this._active < this.limit) {
      this._active++;
      return true;
    }
    return false;
  }

  /**
   * Release a previously acquired slot and unblock the next waiting caller
   * (if any).
   */
  release(): void {
    this.returnSlot("release");
  }

  /**
   * Convenience wrapper: acquires a slot, runs `fn`, and releases the slot
   * when `fn` settles (whether it resolves or rejects).
   *
   * @param fn - The async function to run while holding the slot.
   * @param priority - Numeric priority forwarded to {@link acquire}. Defaults
   *   to `0` ({@link PRIORITY_SPECIFY}).
   */
  async run<T>(fn: () => Promise<T>, priority: number = 0): Promise<T> {
    await this.acquire(priority);
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  /**
   * Run a nested helper agent within the current caller's slot context.
   *
   * Unlike {@link run}, `runNested` does NOT enter the wait queue — it bumps
   * `_active` directly so the helper begins immediately. The bump keeps
   * {@link activeCount} an honest report of how many agent sessions exist
   * right now, even though the helper bypasses the usual fairness queue.
   *
   * Intended use: a parent agent (executor, triage) is suspended awaiting a
   * synchronous sub-agent's tool result (typically a reviewer). The parent
   * makes no LLM calls while suspended, so the total number of LLM-active
   * agents at any moment is still bounded by `maxConcurrent` — but two agent
   * sessions exist, which `runNested` reflects in `activeCount`. This is
   * intentionally a soft breach of the limit: it preserves forward-progress
   * fairness for the in-flight task (no queue stealing) and avoids the
   * deadlock that would occur if both parent and child needed a queued slot.
   */
  async runNested<T>(fn: () => Promise<T>): Promise<T> {
    this.acquireNestedSlot();
    try {
      return await fn();
    } finally {
      this.releaseNestedSlot();
    }
  }

  /** Reserve a nested helper-agent slot without queueing. */
  acquireNestedSlot(): void {
    this._active++;
    this._nestedActive++;
  }

  /** Return a nested helper-agent slot. */
  releaseNestedSlot(): void {
    if (this._nestedActive > 0) this._nestedActive--;
    this.returnSlot("runNested");
  }

  /**
   * FNXC:Scheduler-Concurrency 2026-06-13-19:58:
   * FN-6423 requires excess slot returns to remain observable without corrupting scheduler capacity accounting. Clamp the active slot count at zero and warn once so a release leak cannot surface as negative `activeCount` or a negative `semaphore used=` diagnostic.
   */
  private returnSlot(source: "release" | "runNested"): void {
    if (this._active <= 0) {
      this._active = 0;
      if (!this._excessReleaseWarned) {
        this._excessReleaseWarned = true;
        concurrencyLog.warn(`AgentSemaphore excess slot return ignored from ${source}; activeCount already 0`);
      }
      this._drain();
      return;
    }

    this._active--;
    this._drain();
  }

  /**
   * Unblock waiters while slots are available.
   *
   * Picks the highest-priority waiter first. Among waiters with the same
   * priority, the one that was enqueued first (FIFO) is chosen.
   */
  private _drain(): void {
    const limit = this.limit; // Uses the guarded getter (returns min 1)
    while (this._waiters.length > 0 && this._active < limit) {
      const idx = this._highestPriorityIndex();
      const [waiter] = this._waiters.splice(idx, 1);
      waiter.resolve();
    }
  }

  /**
   * Find the index of the highest-priority waiter. When multiple waiters
   * share the highest priority, the first one (lowest index = earliest
   * enqueued) is returned, preserving FIFO within the same priority level.
   */
  private _highestPriorityIndex(): number {
    let bestIdx = 0;
    let bestPriority = this._waiters[0].priority;
    for (let i = 1; i < this._waiters.length; i++) {
      if (this._waiters[i].priority > bestPriority) {
        bestPriority = this._waiters[i].priority;
        bestIdx = i;
      }
    }
    return bestIdx;
  }
}

/**
 * FNXC:Scheduler-Concurrency 2026-06-27-19:50:
 * Project engines share one global AgentSemaphore, so each runtime needs scope-local slot accounting. When a project stops or pauses after abort+drain, return only that project's residual held slots to the shared pool so other projects regain capacity without releasing slots held by still-running projects.
 */
export class ScopedAgentSemaphore extends AgentSemaphore {
  private readonly delegate: AgentSemaphore;
  private _held = 0;

  constructor(delegate: AgentSemaphore) {
    super(() => delegate.limit);
    this.delegate = delegate;
  }

  /** Number of slots this scope currently owns in the delegated semaphore. */
  get heldCount(): number {
    return this._held;
  }

  /** Shared-pool active count, preserving scheduler/metrics semantics. */
  override get activeCount(): number {
    return this.delegate.activeCount;
  }

  /**
   * Shared-pool nested count, kept in the same frame of reference as
   * {@link activeCount} (both read the delegate). Nested slots reserved through
   * this scope's {@link runNested} bump the delegate, so recovery reading the
   * delegate's nested total never treats a live nested slot as leaked excess.
   */
  override get nestedActiveCount(): number {
    return this.delegate.nestedActiveCount;
  }

  override get waitingCount(): number {
    return this.delegate.waitingCount;
  }

  override get availableCount(): number {
    return this.delegate.availableCount;
  }

  override get limit(): number {
    return this.delegate.limit;
  }

  override snapshot(): { activeCount: number; waitingCount: number; availableCount: number; limit: number } {
    return this.delegate.snapshot();
  }

  override reconcileActiveCount(maxActive: number): { before: number; after: number; changed: boolean } {
    const bounded = Math.max(0, Math.floor(maxActive));
    const before = this._held;
    if (before > bounded) {
      const returned = before - bounded;
      this._held = bounded;
      for (let i = 0; i < returned; i++) {
        this.delegate.release();
      }
    }
    return { before, after: this._held, changed: before !== this._held };
  }

  override async acquire(priority: number = 0): Promise<void> {
    await this.delegate.acquire(priority);
    this._held++;
  }

  override tryAcquire(): boolean {
    const acquired = this.delegate.tryAcquire();
    if (acquired) this._held++;
    return acquired;
  }

  override release(): void {
    if (this._held <= 0) return;
    this._held--;
    this.delegate.release();
  }

  override async run<T>(fn: () => Promise<T>, priority: number = 0): Promise<T> {
    await this.acquire(priority);
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  override async runNested<T>(fn: () => Promise<T>): Promise<T> {
    this.delegate.acquireNestedSlot();
    this._held++;
    try {
      return await fn();
    } finally {
      if (this._held > 0) {
        this._held--;
        this.delegate.releaseNestedSlot();
      }
    }
  }

  /**
   * Return every slot still attributed to this scope.
   *
   * Late normal releases from already-aborted agents become no-ops because the
   * scope's held count is zeroed before returning residual slots to the pool.
   */
  returnAllHeldSlots(): number {
    const residual = this._held;
    if (residual <= 0) return 0;

    this._held = 0;
    for (let i = 0; i < residual; i++) {
      this.delegate.release();
    }
    return residual;
  }
}
