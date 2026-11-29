/*
FNXC:WorkItemClaimLease 2026-11-26-09:31 (RUFU-1222):
A lease is only meaningful if a live holder renews it, and this is that holder.

The measured defect it removes: the four claims held by LIVE executor sessions on 2026-11-25 read
`lease_owner = 'executor:<card>'` with `lease_expires_at = NULL`. Two opposite failures lived in that one
shape — while the process lived, nothing had to be true about the row; when it died, the row was
indistinguishable from a live claim, so every recovery lane that consults liveness refused to repair the
card (auto-merge `live-session` hold, review dispatch reap, FN-8492's skip).

Rules this holder keeps:
- It claims the row's defence ONCE, at arm time, so a claim written with no expiry is defended from the
  moment the run that owns it exists rather than at the first tick.
- It renews by (card, owner), the same identity the run claimed with, because a graph run replaces its own
  continuation row (`replaceActiveTaskWorkflowContinuation` retires the resumed row and installs the
  principal fence). A timer keyed on an item id would defend a row that no longer exists.
- Renewal is the store's guarded write: only `state = 'running'` rows owned by THIS owner are extended, so
  a retirement by the reconciliation lane ends this timer's relevance without this timer ever knowing —
  `renewed: 0` is the honest answer, not an error to retry.
- Renewal failures are logged, never thrown, and never cancel the run. Losing a lease write is a
  degradation the reconciliation resolves with proofs; killing live work over a telemetry-grade write is
  the opposite trade.
- `stop()` stops renewing and clears nothing. The lease then lapses on its own clock, which is the desired
  end state for a claim the run left `running`, while the run's own terminal dispositions already write
  `leaseOwner: null` where they own the outcome.
*/
import {
  WORK_ITEM_CLAIM_LEASE_MS,
  WORK_ITEM_CLAIM_RENEW_INTERVAL_MS,
  workItemClaimExpiry,
} from "../workflows/claim-liveness.js";

export interface WorkItemClaimRenewStore {
  renewWorkItemClaimLeases(
    taskId: string,
    leaseOwner: string,
    opts: { leaseDurationMs: number; now?: string },
  ): Promise<{ renewed: number; leaseExpiresAt: string }>;
}

export interface WorkItemClaimLeaseHandle {
  /** Stop renewing and await any in-flight renewal. Idempotent, and never throws. */
  stop(): Promise<void>;
  /** The next expiry the holder published — for logs and tests, never for a decision. */
  currentExpiry(): string | null;
}

export interface ArmWorkItemClaimLeaseInput {
  taskId: string;
  /** The SAME `lease_owner` string the run wrote when it took the claim (`executor:<card>`). */
  leaseOwner: string;
  /*
  FNXC:WorkItemClaimLease 2026-11-26-11:22 (RUFU-1222):
  Owners this run INHERITED rather than authored. A graph run resumed onto a row that was already
  `running` keeps that row's `lease_owner` — commonly `planning-continuation-dispatch:<uuid>:0`, whose
  renewer was the `setInterval` of a triage turn that died with its process. A holder that renews only
  the owner string it would have written itself defends nothing on that card, and the row then lapses
  mid-session: the in-process liveness leg protects the live case, but every durable consumer
  (`merge-rearm`, pre-release worktree reclaim) reads a claim that stopped being defended by a run that
  is plainly running. Each owner here gets the same renewal, on the same tick, under the same guard.
  */
  inheritedLeaseOwners?: readonly string[];
  leaseMs?: number;
  renewMs?: number;
  /** Test seam for the renewal clock. */
  now?: () => number;
  /** Optional sink for renewal outcomes; the holder never logs by itself. */
  onEvent?: (event: { kind: "armed" | "renewed" | "lost" | "error"; renewed: number; error?: string }) => void;
}

export interface ArmWorkItemClaimLeaseDeps {
  store: WorkItemClaimRenewStore;
}

export function armWorkItemClaimLease(
  deps: ArmWorkItemClaimLeaseDeps,
  input: ArmWorkItemClaimLeaseInput,
): WorkItemClaimLeaseHandle {
  const leaseMs = input.leaseMs ?? WORK_ITEM_CLAIM_LEASE_MS;
  const renewMs = input.renewMs ?? WORK_ITEM_CLAIM_RENEW_INTERVAL_MS;
  const now = input.now ?? (() => Date.now());

  let expiry: string | null = null;
  let stopped = false;
  let inFlight: Promise<unknown> = Promise.resolve();

  /* One owner (the run's own) plus any it inherited, deduped, blanks dropped. A list rather than a
   * second timer so a run cannot end up defending an inherited row on a different clock than its own. */
  const owners = [...new Set(
    [input.leaseOwner, ...(input.inheritedLeaseOwners ?? [])].map((owner) => owner.trim()).filter(Boolean),
  )];

  const renewOnce = async (): Promise<number> => {
    if (stopped) return 0;
    let renewedTotal = 0;
    for (const owner of owners) {
      try {
        const result = await deps.store.renewWorkItemClaimLeases(input.taskId, owner, {
          leaseDurationMs: leaseMs,
          now: new Date(now()).toISOString(),
        });
        if (result.renewed > 0) {
          renewedTotal += result.renewed;
          expiry = result.leaseExpiresAt;
        }
      } catch (error) {
        /* A failed write is a degradation the reconciliation resolves with proofs; killing live work
         * over a telemetry-grade write is the opposite trade. Never rethrow it into the run. */
        input.onEvent?.({
          kind: "error",
          renewed: renewedTotal,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (renewedTotal > 0) input.onEvent?.({ kind: "renewed", renewed: renewedTotal });
    else {
      /*
      Nothing was extended. Either the run's claim was retired by another lane or it moved out of
      `running` — both mean this timer no longer owns anything to defend. Report it once and keep the
      interval alive: the same run can legitimately re-take a claim (a resume re-installs its fence),
      and the next tick re-defends it if so.
      */
      input.onEvent?.({ kind: "lost", renewed: 0 });
    }
    return renewedTotal;
  };

  const timer = setInterval(() => {
    inFlight = renewOnce();
  }, renewMs);
  // The holder must never be the reason a process stays alive.
  (timer as { unref?: () => void }).unref?.();

  // Arm-time defence: the run owns this claim NOW, so it stamps its own expiry instead of waiting a tick.
  inFlight = renewOnce().then((renewed) => {
    input.onEvent?.({ kind: "armed", renewed });
  });

  return {
    currentExpiry: () => expiry,
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await inFlight.catch(() => undefined);
    },
  };
}

/** The expiry a claim should carry at the moment it is written. Thin alias kept here so the executor's
 * claim sites and the renewal loop cannot pick two different TTLs. */
export function freshWorkItemClaimExpiry(nowMs: number = Date.now()): string {
  return workItemClaimExpiry(nowMs);
}
