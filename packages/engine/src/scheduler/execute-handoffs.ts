import type { Task } from "@fusion/core";
import {
  dropPreHeldExecutorSlot,
  projectAdmissionCoordinator,
  type AdmissionCandidate,
} from "../concurrency/concurrency.js";
import { schedulerLog } from "../logger.js";

/*
FNXC:ConcurrencyAdmission 2026-12-05-04:45 (RUFU-879):
The execute lane's handoff ledger, extracted from `Scheduler`.

WHAT A HANDOFF IS. A cross-lane admission can grant an execute card capacity that the execute lane has
not spent yet, and that grant survives the call that made it. It is three facts in three places: the
coordinator's project reservation, the pre-held executor registration (plus its host slot when a
semaphore exists), and this lane's ownership marker. Any one of them left behind is permanent — the
reservation keeps the project at its cap forever, the registration keeps a host slot the executor will
never come back for, and the marker suppresses the card (usually the longest-waiting one on the board)
from the lane view for the rest of the process.

WHY IT IS ITS OWN MODULE AND NOT A BLOCK OF SCHEDULER METHODS. `Scheduler` sits above its grandfathered
line ceiling and is declared shrink-only, so new machinery of this size belongs somewhere it can be
read and tested on its own. The separation is real, not cosmetic: the ledger knows nothing about
sweep passes, columns, stores, or settings. It is handed a verdict when it must consult the board and a
release hook for the host slot, and it owns exactly two questions — which claims the lane currently
carries, and what it takes to end one.

THE ONE RULE THE CALLERS MUST KEEP. Exactly this module ends a claim, at every place a claim ends: the
pass's own `finally`, `stop()`, the dispatched-move transfer arm, a symbol-lock refusal, the reservation
handle's release, and the closure `catch`. `retire` is idempotent because those paths overlap within a
single admission (a refusal runs its own unwind AND the pass-end belt runs), where a second call must be
a no-op rather than a double release.
*/

/** How a claim ended. `dispatched-transfer` is the one disposition that returns nothing. */
export type ExecuteHandoffEndReason =
  | "dispatched-transfer"
  | "pass-end"
  | "stop"
  | "refused"
  | "stale";

/** What the ledger can answer about itself, for the lane view and for tests. */
export interface ExecuteHandoffLedgerState {
  carried: string[];
  pendingReservations: AdmissionCandidate[];
}
/**
 * Owns the execute lane's outstanding handoffs: who carries them, what still counts as outstanding,
 * and the single operation that ends one.
 */
export class ExecuteHandoffLedger {
  private readonly carried = new Map<string, AdmissionCandidate>();
  private readonly marked = new Set<string>();
  /**
   * The outstanding-claims list, mutated IN PLACE by carry/retire so the array the pass projection
   * publishes stays live: a handoff arrives when some OTHER lane calls `admitNext`, which is outside any
   * pass, so a list snapshotted at pass end would answer "nothing outstanding" about a claim that exists
   * this instant — and answering that question is the field's only purpose.
   */
  private readonly pending: AdmissionCandidate[] = [];

  constructor(
    /**
     * Returns a held host permit to its semaphore. The caller owns the semaphore; this module only ever
     * asks for the release after `dropPreHeldExecutorSlot` reported that THIS call removed the entry, so
     * two unwind paths can never both return the same permit.
     */
    private readonly releaseHostSlot: () => void,
  ) {}

  /** The cards whose claim this lane holds, in the order they arrived. */
  get carriedTaskIds(): string[] {
    return [...this.carried.keys()];
  }

  has(taskId: string): boolean {
    return this.carried.has(taskId);
  }

  /** Snapshot for the lane view; `pendingReservations` is the live list, not a copy. */
  get state(): ExecuteHandoffLedgerState {
    return { carried: this.carriedTaskIds, pendingReservations: this.pending };
  }

  /**
   * Take a handoff a cross-lane admission just granted this lane.
   *
   * `admitNext` calls `reserve()` then `start()` — the project reservation and the pre-held executor
   * slot are already registered before this runs — so taking a handoff writes OWNERSHIP ONLY. No
   * capacity is acquired here, and none may be released here either.
   */
  carry(candidate: AdmissionCandidate): void {
    this.marked.add(candidate.taskId);
    this.carried.set(candidate.taskId, candidate);
    if (!this.pending.some((row) => row.taskId === candidate.taskId)) this.pending.push(candidate);
  }
  /**
   * End one outstanding handoff and return everything it held.
   *
   * Idempotent by construction: the first call for a card does the work, every later one finds no
   * marker and returns without touching capacity.
   */
  retire(taskId: string, reason: ExecuteHandoffEndReason): boolean {
    const wasCarried = this.carried.delete(taskId);
    const wasMarked = this.marked.delete(taskId);
    if (!wasCarried && !wasMarked) return false;
    const at = this.pending.findIndex((row) => row.taskId === taskId);
    if (at >= 0) this.pending.splice(at, 1);
    if (reason === "dispatched-transfer") {
      /*
      The card reached its WIP lane, so the claim is not ending — it is transferring. The executor owns
      the host slot from here (`takePreHeldExecutorSlot` in run-with-executor-semaphore and
      execute-workflow-graph), and the coordinator reservation was already released by the released
      loop. Releasing either here would hand back capacity a running agent is mid-use of, which is the
      opposite failure from the leak this class exists to prevent.
      */
      return true;
    }
    if (dropPreHeldExecutorSlot(taskId)) this.releaseHostSlot();
    projectAdmissionCoordinator.releaseReservation(taskId);
    schedulerLog.debug(`Execute handoff retired for ${taskId} (${reason})`);
    return true;
  }

  /** End every claim this lane carries. Used by `stop()`, where no pass will ever run again. */
  retireAll(reason: ExecuteHandoffEndReason): number {
    let retired = 0;
    for (const taskId of this.carriedTaskIds) {
      if (this.retire(taskId, reason)) retired += 1;
    }
    return retired;
  }

  /**
   * Revalidate every carried handoff against the live board and end the ones that cannot be honoured.
   *
   * A handoff is a promise that this lane CAN dispatch the card. It stops being true the moment the
   * card is deleted, soft-deleted, parked by its owner, or moved out of the lane it was priced in, and
   * an unkeepable promise is not harmless: it holds a project reservation and often a host slot while
   * suppressing the card from the very view that exists to surface it.
   *
   * The caller supplies the verdict, never this module: a literal column id here would be a second
   * lane vocabulary, and on a renamed board a card already sitting in its WIP lane would read as still
   * honourable. `unknown` — a lookup that threw — KEEPS the handoff, because losing a claim on a failed
   * read is how a card that was promised a slot loses it to a hiccup.
   */
  revalidate(
    lookup: (taskId: string) => Task | null | undefined,
    classify: (task: Task) => { alreadyDispatched: boolean; heldInTerminalLane: boolean },
  ): number {
    let retired = 0;
    for (const taskId of this.carriedTaskIds) {
      let live: Task | null | undefined;
      try {
        live = lookup(taskId);
      } catch {
        continue;
      }
      const honourable = live
        && live.deletedAt == null
        && live.paused !== true
        && live.userPaused !== true
        && !classify(live).alreadyDispatched
        && !classify(live).heldInTerminalLane;
      if (honourable) continue;
      if (this.retire(taskId, "stale")) retired += 1;
    }
    return retired;
  }
}
