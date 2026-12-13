/*
FNXC:PumpGuardOwnership 2026-11-11-14:23 (RUFU-593):
The model here is deliberately NOT an outside `Promise.race` that yanks the guard away at a deadline.
That shape bounds the *caller* and leaves the *body* free to keep writing status rows, taking
reservations and handing off work — which is how a "recovered" pump ends up doing the same work twice
alongside the pass that replaced it.

It is the merge lane's contract, generalised: the deadline REVOKES AUTHORITY (aborts the handle's
signal, raising the fence), the body exits itself through its own `finally`, and a successor cannot
begin its own side effects until the superseded body settles or a bounded settle latch expires. That is
the same two-part machinery `project-engine.ts` already runs as `createMergeWriteFence()` +
`trackMergeBody()` + `awaitPriorMergeBodySettle()`, whose own comment at L946-953 states the rule
outright: "A claim alone is not enough", because "the bounded settle latch can release while an aborted
body still runs". Reusing the semantics rather than forking them is why this file imports nothing from
`merge/` and edits nothing there.

Three properties a reader must keep:
 1. The deadline touches the signal and NOTHING ELSE. Guard state is released only by the pass's own
    exit path, through the generation-checked `release(handle)`.
 2. The watchdog stays reachable. A body stuck on an await it cannot cancel never notices the abort, so
    the fuse (the pump's existing force-open branch) still fires; it is now a last resort instead of
    the only release path.
 3. `safePhases` is not a safety mechanism. It names the CANCELLATION CHECKPOINTS a body polls so a
    cooperative exit actually happens; it cannot constrain what an already-released body does. The
    fence is what does that, and tests must prove the fence, not the list.
*/

import type { GuardHandle, SingleFlightGuard } from "./single-flight-guard.js";
import { GuardSupersededError } from "./single-flight-guard.js";

export { GuardSupersededError };

/** Default bound on how long a successor waits for a superseded body to settle. Mirrors `mergeBodySettleTimeoutMs`. */
export const DEFAULT_PASS_BODY_SETTLE_TIMEOUT_MS = 60_000;

  /** Why a guarded pass did not run its body. */
export type GuardedPassOutcome<T> =
  /** The body ran and returned. A body that THROWS is re-thrown by `runGuardedPass`, not reported here. */
  { ran: true; value?: T }
  /** Another pass owns the guard and is not aged past the fuse threshold: this call is dropped. */
  | { ran: false; reason: "held" }
  /** The guard was held, aged past the fuse, force-opened, and this pass still could not claim (a race). */
  | { ran: false; reason: "lost-claim-race" };

export interface GuardedPassOptions<T> {
  guard: SingleFlightGuard;
  /** Stable name for this pump, used in the fence error and log lines (e.g. "triage-poll"). */
  ownerLabel: string;
  /**
   * Cooperative-cancellation bound. At expiry the handle's signal aborts, so every fenced seam in the
   * body starts refusing; the body's own exit then releases the guard. Guard state is never touched.
   */
  deadlineMs: number;
  /**
   * The pump's existing watchdog threshold. Omit to keep a pass that only ever refuses when held.
   *
   * FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593): this bound is measured against PROGRESS
   * STALENESS (`now - progressAt`), never against elapsed-since-claim. That is the FN-519 lesson the
   * continuation drain already encodes (`CONTINUATION_DRAIN_STALL_MS` compares against
   * `workflowContinuationDrainProgressAt`): a pass still marking progress is doing honest slow work on
   * a big board, and force-opening it destroys work rather than recovering it. Elapsed-since-claim is
   * still what the operator's sentence quotes, because "the pass has been in flight for N minutes" is
   * the fact an operator reads; only the DECISION uses staleness.
   */
  watchdogMs?: number;
  /**
   * Fired exactly once per force-open, before this pass proceeds. The pump keeps its own sentence and
   * any durable reporting here, so the operator-visible fuse line is unchanged by this refactor.
   * `stuckMs` is elapsed-since-claim (what the sentence quotes); `stalledMs` is what decided it.
   */
  onFuse?: (info: { stuckMs: number; inFlightMs: number; stalledMs: number; phase: string }) => void;
  /**
   * Fired in the pump's own process when THIS pass's deadline expires, right after the handle's signal
   * aborts. For a pump whose body can sit on an await it cannot cancel, the abort is necessary but not
   * sufficient — the merge lane is exactly that pump, and its lever is `abortActiveMerge()`, which makes
   * `raceMergeWithAbort` reject so the drain reaches its own `finally` and releases the guard.
   *
   * FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593): this hook may only reach the pump's own
   * deterministic release. It must not touch guard state — release stays the body's exit path, checked
   * against the claiming generation — or the deadline would become the second release authority this
   * refactor exists to remove.
   */
  onDeadline?: (handle: GuardHandle) => void;
  /** How long to wait a superseded body before proceeding anyway. Test-overridable, like `mergeBodySettleTimeoutMs`. */
  settleTimeoutMs?: number;
  /**
   * Warn sink for the settle-latch timeout, the fuse, and a failing body; defaults to nothing so a caller
   * without a logger stays silent. The second argument carries the caught value on the pass-failure line so
   * a lane whose logger takes an error object (e.g. `engineLog.warn(msg, err)`) keeps its stack; a sink that
   * only wants the sentence declares one parameter and stays assignable.
   */
  warn?: (message: string, error?: unknown) => void;
  /**
   * Clock for the fuse's elapsed reading. MUST be the clock the guard was constructed with, or the
   * watchdog would compare a wall clock against a different clock's stamp. Defaults to Date.now, which
   * is what every pump uses in production; tests inject the same fake into both.
   */
  clock?: () => number;
  /** The pump body. Must route every side effect through `handle.fence`. */
  body: (handle: GuardHandle) => Promise<T>;
}

/**
 * Await a prior body under a bounded latch.
 *
 * Returns `true` when the body settled and `false` when the latch expired. Mirrors
 * `awaitPriorMergeBodySettle()`: the timer is `unref()`'d so it cannot hold the process open, cleared
 * on settle, and the abandoned promise's late settlement is logged only, never acted on.
 */
export async function awaitPriorBodySettle(
  prior: Promise<unknown> | undefined,
  timeoutMs: number,
  onTimeout?: (timeoutMs: number) => void,
): Promise<boolean> {
  if (!prior) return true;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timeoutHandle = setTimeout(() => resolve("timeout"), timeoutMs);
    timeoutHandle.unref?.();
  });
  try {
    const winner = await Promise.race([
      Promise.resolve(prior).then(() => "settled" as const, () => "settled" as const),
      timeout,
    ]);
    if (winner === "timeout") {
      onTimeout?.(timeoutMs);
      return false;
    }
    return true;
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

/**
 * Run one guarded pump pass.
 *
 * @returns a {@link GuardedPassOutcome}; `ran: false` means this call was dropped, which is the same
 * observable behaviour the hand-rolled `if (this.polling) return;` guard had, minus the permanence.
 */
export async function runGuardedPass<T>(options: GuardedPassOptions<T>): Promise<GuardedPassOutcome<T>> {
  const { guard, ownerLabel, deadlineMs, watchdogMs, onFuse, body } = options;
  const settleTimeoutMs = options.settleTimeoutMs ?? DEFAULT_PASS_BODY_SETTLE_TIMEOUT_MS;

  let handle = guard.claim(ownerLabel, deadlineMs);

  if (!handle) {
    const held = guard.activeHandle();
    if (!held) return { ran: false, reason: "held" };
    const now = (options.clock ?? Date.now)();
    const stuckMs = guard.state.since > 0 ? now - guard.state.since : 0;
    const stalledMs = (guard.state.progressAt || guard.state.since) > 0
      ? now - (guard.state.progressAt || guard.state.since)
      : 0;
    // Below the fuse threshold this drops exactly as the old guard did: a poll is genuinely in flight,
    // or it is slow but still advancing.
    if (watchdogMs === undefined || stalledMs < watchdogMs) return { ran: false, reason: "held" };

    const superseded = guard.supersede(held);
    if (!superseded) return { ran: false, reason: "lost-claim-race" };
    onFuse?.({
      stuckMs,
      inFlightMs: superseded.inFlightMs,
      stalledMs: superseded.stalledMs,
      phase: superseded.phase,
    });
    /*
    FNXC:PumpGuardOwnership 2026-11-11-14:23: the successor does not start its own side effects while an
    unsettled orphan still exists. The orphan's authority is already revoked, so exceeding the latch is
    survivable by construction — that is Design lock A, and it is what makes waiting *bounded* honest
    rather than a gamble.
    */
    await awaitPriorBodySettle(superseded.body, settleTimeoutMs, (ms) => {
      options.warn?.(
        `${ownerLabel}: superseded pass did not settle within ${ms}ms after force-open — proceeding on the revoked-authority fence`,
      );
    });
    handle = guard.claim(ownerLabel, deadlineMs);
    if (!handle) return { ran: false, reason: "lost-claim-race" };
  }

  // The deadline raises the fence and nothing else. An already-aborted signal is a no-op, so a pass
  // that finishes early leaves a harmless expired timer behind, cleared below.
  let deadlineHandle: ReturnType<typeof setTimeout> | undefined;
  if (deadlineMs > 0) {
    deadlineHandle = setTimeout(() => {
      guard.cancel(handle!);
      // The abort comes first, always: a lever that lets the body run on while its fence is already
      // raised can only ever make the window wider.
      try {
        options.onDeadline?.(handle!);
      } catch (err) {
        options.warn?.(`${ownerLabel}: pass-deadline lever threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, deadlineMs);
    deadlineHandle.unref?.();
  }

  const bodyPromise = (async () => body(handle!))();
  guard.attachBody(handle, bodyPromise);
  try {
    const value = await bodyPromise;
    return { ran: true, value };
  } catch (error) {
    /*
    FNXC:PumpGuardOwnership 2026-12-02-08:55 (RUFU-593):
    The failure is logged here with the pump's own name attached, and then RE-THROWN. Swallowing it would
    move the lane's error handling into the coordinator, and the four pumps do not agree on what a failed
    pass means: the merge drain's two call sites each log their own operator-facing sentence
    (`Merge queue drain failed unexpectedly` / `Coordinator-admitted merge drain failed`) from a `.catch`,
    and a swallowed error silently deletes both — the pump then looks healthy in the log while no merge ran.
    Logging and re-throwing keeps each pump's pre-existing propagation, which is what "the guard changed
    ownership, not behaviour" requires.
    */
    options.warn?.(
      `${ownerLabel}: pass failed: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
    throw error;
  } finally {
    if (deadlineHandle) clearTimeout(deadlineHandle);
    // Only this pass's own exit releases the guard, and only while it still owns it.
    guard.release(handle);
  }
}
