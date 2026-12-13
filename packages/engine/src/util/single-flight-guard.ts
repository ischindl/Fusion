/*
FNXC:PumpGuardOwnership 2026-11-11-14:23 (RUFU-593):
Four engine pumps (triage poll, scheduler pass, merge-queue drain, workflow-continuation drain) each
held a hand-rolled in-flight marker: a boolean plus a `*Since` clock. Three of the four had no owner,
so a superseded pass that finally unwound could clear the guard its SUCCESSOR legitimately held and let
a third pass in. Measured consequence: 113 watchdog force-opens in one production day
(`grep -c 'still marked in-flight'`), with planning admitting 0 cards at `maxConcurrent=12`.

The verified shape of the defect is NOT "an exception skipped the finally" — all three pumps already
released their boolean inside `finally` (triage.ts L3401, scheduler.ts L2861, project-engine.ts L6647),
and a finally runs on exception unwind. The wedge is an `await` that never settles, so the finally
never runs. A release cannot be fixed by adding another `finally`; it needs (a) a bounded wait at the
choke point so the body settles and releases in the ordinary course, and (b) an owner fence so that
when a pass IS superseded, its late exit cannot damage its successor.

This module is (b): one guard with exactly one owner at a time, where only the owner may release. It
deliberately models two pieces the repo already ships rather than inventing a third contract:
 - generation-owned release, copied from the only one of the four guards that already could not be
   unlocked by a superseded pass (`in-process-runtime.ts`: generation incremented at claim, compared in
   the finally), and
 - write-authority revocation via AbortSignal, modelled on `createMergeWriteFence()` (suppress
   diagnostics to a no-op, refuse mutations by throwing), because bounding a WAIT does not disarm the
   body being waited on.

Deliberately NOT here: deadline enforcement. A guard that releases itself when a timer fires is the
outside-`Promise.race` model this fix must not use — it bounds the caller and leaves the body free to
keep mutating. The deadline lives in `pump-deadline.ts`, aborts the signal only, and guard state is
released solely by the pass's own exit path.
*/

/** Categories for a fenced side effect. Mirrors the merge fence's bucketing: diagnostics suppress, mutations refuse. */
export type GuardWriteCategory = "log" | "lifecycle" | "dispatch" | "reservation" | "audit";

/** Thrown by {@link GuardFence.assertSideEffectsOwned} once the handle no longer owns its side effects. */
export class GuardSupersededError extends Error {
  constructor(ownerLabel: string, generation: number) {
    super(`Pump pass superseded: ${ownerLabel} generation ${generation} no longer owns the guard`);
    this.name = "GuardSupersededError";
  }
}

/**
 * The write-authority half of the contract. A body that ignores cancellation is neutered, not trusted:
 * every mutation seam goes through `performWrite`/`assertSideEffectsOwned`, so once the handle is
 * superseded or cancelled the body can no longer write a status, stamp `queued`, take a reservation or
 * symbol lock, register a pre-held executor slot, or hand work off.
 */
export interface GuardFence {
  /** True once this handle's authority is revoked (superseded or cancelled). */
  isRevoked(): boolean;
  /** Run `fn` only while this handle owns its side effects; otherwise suppress to a no-op and count it. */
  performWrite<T>(category: GuardWriteCategory, fn: () => T | Promise<T>): Promise<T | undefined>;
  /** Throw {@link GuardSupersededError} if authority is revoked. Use before an irreversible action. */
  assertSideEffectsOwned(category?: GuardWriteCategory): void;
  /** How many writes this handle suppressed after revocation (in-process diagnostics only). */
  readonly suppressedCount: number;
}

/** An owned claim. Carries everything the holder needs to act and to release safely. */
export interface GuardHandle {
  readonly ownerLabel: string;
  readonly generation: number;
  /** Revoked by the pass deadline or by `supersede()`. Bodies must never construct or abort this themselves. */
  readonly signal: AbortSignal;
  readonly fence: GuardFence;
  /** Wall clock at claim, for the watchdog's elapsed reading and the slow-pass line. */
  readonly claimedAt: number;
  /** Wall clock at which the pass deadline revokes authority (0 when the pass declared no deadline). */
  readonly deadlineAt: number;
  /** True once the deadline or a supersede revoked this handle's authority. */
  isCancelled(): boolean;
}

/** Read-only projection of the guard, for a watchdog branch and for tests. */
export interface GuardState {
  active: boolean;
  ownerLabel: string | null;
  since: number;
  phase: string;
  /** Wall clock of the last accepted progress mark (0 when no pass owns the guard). */
  progressAt: number;
  generation: number;
  deadlineAt: number;
}

/** Result of {@link SingleFlightGuard.supersede}: the revoked handle plus the body a successor may bound-wait. */
export interface SupersedeResult {
  handle: GuardHandle;
  /** The superseded body while still unsettled, so a successor can wait it out under a latch. */
  body: Promise<unknown> | undefined;
  inFlightMs: number;
  stalledMs: number;
  phase: string;
}

export interface SingleFlightGuard {
  /**
   * Claim the guard, or return `undefined` when a live owner holds it.
   *
   * Refusal is progress-aware in effect (a pass still calling `markProgress` is doing honest slow work
   * and must be refused — the FN-519 lesson that a slow pass is not a wedged pass). This method never
   * supersedes on its own: forcing an aged pass open is the pump's explicit watchdog decision through
   * {@link supersede}, so the fuse stays visible at the call site that logs it.
   */
  claim(ownerLabel: string, deadlineMs?: number): GuardHandle | undefined;
  /** Release, but only if `handle`'s generation is still current. Returns false when the release is refused. */
  release(handle: GuardHandle): boolean;
  /** Record progress; a write from a mismatched generation is ignored so a late body cannot disarm a successor. */
  markProgress(handle: GuardHandle, phase: string): void;
  /** The current owner, for a watchdog branch that has decided to force the guard open. */
  activeHandle(): GuardHandle | undefined;
  /**
   * Revoke `handle`'s write authority WITHOUT clearing ownership. This is what a pass deadline does:
   * it raises the fence and lets the body exit itself.
   */
  cancel(handle: GuardHandle): void;
  /**
   * Revoke `handle`'s write authority AND clear its ownership so a successor may claim.
   * Returns the still-unsettled body so the successor can bound-wait before its own first side effect.
   */
  supersede(handle: GuardHandle): SupersedeResult | undefined;
  /** Attach the pass body so a later supersede can hand an unsettled orphan to its successor (the merge lane's `trackMergeBody` role). */
  attachBody(handle: GuardHandle, body: Promise<unknown>): void;
  /**
   * Clear ownership AND body bookkeeping for the explicit stop()/start() path only. A guard claimed by
   * a pass that never settled must not survive a settings-driven re-registration inside one process.
   * Unlike {@link supersede} this produces no successor, but it still revokes the orphan's authority.
   */
  reset(): void;
  readonly state: GuardState;
}

/**
 * A single-flight guard with exactly one owner at a time.
 *
 * @param clock - Injectable clock so tests drive elapsed time with fake timers; defaults to Date.now.
 */
export function createSingleFlightGuard(
  clock: () => number = () => Date.now(),
): SingleFlightGuard {
  let active: GuardHandle | undefined;
  /** Controller behind each issued handle, kept out of the public surface so only the guard can abort. */
  const controllers = new WeakMap<GuardHandle, AbortController>();
  /** Body of the current claim, tracked so a supersede can hand an unsettled orphan to its successor. */
  let activeBody: Promise<unknown> | undefined;
  let bodyHandle: GuardHandle | undefined;
  let generation = 0;
  let since = 0;
  let phase = "idle";
  let progressAt = 0;
  let deadlineAt = 0;

  /**
   * Authority is read live from the signal rather than cached. That liveness is what makes an
   * asynchronous revoke visible to a seam that runs later, and it is the property the merge fence
   * documents: a closure- or loop-entry check cannot cover a later write.
   */
  const isRevoked = (handle: GuardHandle): boolean => handle.signal.aborted === true;

  /** Clear ownership bookkeeping. Never aborts; callers abort first via cancel()/supersede(). */
  const clearOwnership = (): void => {
    active = undefined;
    since = 0;
    progressAt = 0;
    phase = "idle";
    deadlineAt = 0;
  };

  /** Drop the tracked body once its handle finishes, so a settled orphan is never handed to a successor. */
  const clearBodyFor = (handle: GuardHandle): void => {
    if (bodyHandle === handle) {
      activeBody = undefined;
      bodyHandle = undefined;
    }
  };

  return {
    claim(ownerLabel, deadlineMs) {
      if (active) return undefined;
      generation += 1;
      const controller = new AbortController();
      const now = clock();
      let suppressedCount = 0;
      // Snapshot the generation for the handle: the closure variable `generation` keeps advancing for
      // later claims, and a handle must keep naming the claim it came from.
      const claimGeneration = generation;
      /*
      FNXC:PumpGuardOwnership 2026-11-11-14:23:
      The fence closes over the AbortController, NOT over the handle object it is being built for. A
      fence that referenced `handle` would be a self-reference inside its own initialiser (rejected by
      lint and unreadable), and reading `handle.signal.aborted` would be strictly less direct than
      reading the controller the guard alone can abort.
      */
      const revoked = (): boolean => controller.signal.aborted === true;

      const fence: GuardFence = {
        isRevoked: revoked,
        performWrite<T>(category: GuardWriteCategory, fn: () => T | Promise<T>): Promise<T | undefined> {
          if (revoked()) {
            suppressedCount += 1;
            // Suppressed rather than refused: a superseded pass's diagnostic write is noise, and
            // throwing from a log call would turn a benign late line into an unhandled rejection.
            void category;
            return Promise.resolve(undefined);
          }
          return Promise.resolve(fn());
        },
        assertSideEffectsOwned(category: GuardWriteCategory = "lifecycle"): void {
          void category;
          if (revoked()) throw new GuardSupersededError(ownerLabel, claimGeneration);
        },
        get suppressedCount() {
          return suppressedCount;
        },
      };

      const handle: GuardHandle = {
        ownerLabel,
        generation: claimGeneration,
        signal: controller.signal,
        fence,
        claimedAt: now,
        deadlineAt: deadlineMs === undefined ? 0 : now + deadlineMs,
        isCancelled: () => controller.signal.aborted === true,
      };
      controllers.set(handle, controller);

      active = handle;
      since = now;
      phase = "claimed";
      progressAt = now;
      deadlineAt = handle.deadlineAt;
      return handle;
    },

    release(handle) {
      // The generation check IS the ownership contract. `in-process-runtime.ts` L4069 already does
      // exactly this and is the only one of the four legacy guards that could not be unlocked by a
      // superseded pass; the three hand-rolled boolean guards had no such test, and could.
      if (!active || active.generation !== handle.generation) return false;
      clearOwnership();
      clearBodyFor(handle);
      return true;
    },

    markProgress(handle, nextPhase) {
      // Ignored for a stale generation: a late progress mark from a wedged pass that finally wakes up
      // must not push a successor's watchdog clock forward and hide a real stall.
      if (!active || active.generation !== handle.generation) return;
      // A revoked handle is not making progress; recording it would silence the fuse on a live wedge.
      if (isRevoked(handle)) return;
      progressAt = clock();
      phase = nextPhase;
    },

    activeHandle() {
      return active;
    },

    cancel(handle) {
      controllers.get(handle)?.abort();
    },

    supersede(handle) {
      if (!active || active.generation !== handle.generation) return undefined;
      const now = clock();
      const inFlightMs = now - since;
      const stalledMs = progressAt > 0 ? now - progressAt : 0;
      const reportedPhase = phase;
      // Abort FIRST: revoking write authority is what makes clearing ownership safe. Clearing the flag
      // without aborting is exactly the old force-open, which released the guard while the body stayed
      // fully capable of reserving a slot, dispatching a session, or landing a merge.
      controllers.get(handle)?.abort();
      const body = bodyHandle === handle ? activeBody : undefined;
      clearOwnership();
      // The returned body stays settled-on-catch so an abandoned rejection cannot surface as unhandled.
      void body?.catch(() => undefined);
      clearBodyFor(handle);
      return { handle, body, inFlightMs, stalledMs, phase: reportedPhase };
    },

    attachBody(handle, body) {
      if (!active || active.generation !== handle.generation) return;
      activeBody = body;
      bodyHandle = handle;
      void body.then(() => clearBodyFor(handle), () => clearBodyFor(handle));
    },

    reset() {
      // Revokes the abandoned body's authority too: `stop()` already intends to cancel in-flight work,
      // and leaving a live signal behind would let an orphan keep dispatching after a restart.
      if (active) controllers.get(active)?.abort();
      clearOwnership();
      activeBody = undefined;
      bodyHandle = undefined;
      // Generation is intentionally NOT zeroed: an orphaned handle must never match a post-reset claim.
    },

    get state(): GuardState {
      return {
        active: active !== undefined,
        ownerLabel: active?.ownerLabel ?? null,
        since,
        phase,
        progressAt,
        generation,
        deadlineAt,
      };
    },
  };
}
