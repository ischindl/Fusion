import type { WorkItemClaimLapseWindows } from "@fusion/core";

/*
FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6):
A type-only import from `@fusion/core`: the occupancy-window bag below is the parameter shape core
defines for its claim reads, and this module stays the only place the two numbers are named.
*/
/*
FNXC:WorkItemClaimLease 2026-11-26-09:31 (RUFU-1222):
ONE authority answers "does this `running` work-item row still assert a live claim?".

Before this module the answer was `row.state === "running"`, in every lane that asked. Measured
2026-11-25 18:58Z on a host where nothing had moved in 30 minutes: 150 rows were `running`, 119 of them
carried a `lease_expires_at` that had ALREADY PASSED (worst 70 days), and the only 4 claims actually held
by live sessions carried `lease_expires_at = NULL`. A state column cannot tell those apart, so every
consumer that trusted it refused to repair the card it was holding: the auto-merge sweep
(`Auto-merge sweep holding RUFU-981: live-session (graph owns the merge decision)`), the review dispatch
reap (`withheld reason=live-in-process-session`), and FN-8492's orphaned-pending pass (any positive
liveness leg is enough to skip).

The asymmetry that made the ledger useless after a death is that the only thing which COULD distinguish
a dead claim from a live one — `executingTaskLock` in `agents/active-session-registry.ts` — is in-process
memory and dies with its process, while the durable row that survives the death asserted liveness
forever. This module reads the durable half.

Three answers, and the fourth is the defect:
- `live`            a lease whose expiry (plus grace) has not arrived. Do not verify, do not resolve.
- `lapsed`          an expiry that passed and was not renewed. A CANDIDATE for verification, never a
                    verdict — the sweep that resolves it proves against reality, not against this row.
- `unattributed`    a claim that never carried an expiry and whose OWN clock is older than the floor.
                    The pre-fix executor shape.
Anything else — no lease owner, an unparseable expiry, a row older than its own unreadable clock — stays
`live`. That is the whitelist-of-owned shape `classifyContinuationHolderOwnership` documents: a default
that is wrong on the first read is wrong forever, and here the wrong default would COST the card its
in-flight work. `unknown` is never `absent` (RUFU-476).

Consumers treat everything except `live` as "this row is not a liveness claim". That is deliberate and
it is why the two non-live shapes are not collapsed into one word: the reconciliation must be able to
tell "its lease expired" from "it never had one", because only the first one proves the holder stopped
renewing.
*/

/** How long a claim defends itself with no renewal. Covers a step session's ordinary work; a holder
 * that outlives it renews (see `executor/work-item-claim-lease.ts`), it does not extend the TTL. */
export const WORK_ITEM_CLAIM_LEASE_MS = 15 * 60_000;

/** How often a live holder re-asserts its claim. Three renews fit inside one TTL, so two failed writes
 * still leave a defended claim — a single transient store error must not end live work. */
export const WORK_ITEM_CLAIM_RENEW_INTERVAL_MS = 5 * 60_000;

/** Slack AFTER `lease_expires_at` before a lapsed claim becomes a candidate, so a renewal already in
 * flight when a sweep read the row cannot lose the race to that sweep. */
export const WORK_ITEM_CLAIM_LAPSE_GRACE_MS = 5 * 60_000;

/** How old a claim with NO expiry must be (on its own `updated_at`) before it is a candidate. Sized to
 * outlast the longest legitimate session-bound claim (the planner's own 90-minute turn) so no live work
 * written before this build ever existed is read as abandoned by the clock alone. */
export const WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS = 90 * 60_000;

/*
FNXC:StaleClaimOwnership 2026-12-04-17:14 (RUFU-1344): one literal per named refusal, declared in the leaf
both lanes already import.

`stale-claim` is a refusal with two readers and one writer. The merge re-arm classifier authors it, and
`reconcile-expired-work-item-claims` is the lane named as its remedy. While each side carried its own copy of
the string, the two could disagree without any check noticing — and a parked card whose refusal the owning
lane cannot read back has no owner at all (AGENTS.md: "A Refusal Class Must Have an Owner, and the Doc Must
Match the Code"). The owner's NAME lives here for the same reason: the merge lane states who it is handing
the card to, and that sentence must be the same literal the owner declares for itself, not a paraphrase.
*/
export const WORK_ITEM_CLAIM_STALE_OCCUPANCY_CODE = "stale-claim";
export const EXPIRED_CLAIM_SWEEP_NAME = "reconcile-expired-work-item-claims";

/*
FNXC:PlannerLogLiveness 2026-12-15-21:16 (RUFU-1325):
ONE shared silence floor for the planner lane's agent-log clock, in the leaf both consumers already import.
RUFU-470's abandoned-planning sweep measured this floor at 40 minutes and requires it as a stated last-session
row bound; RUFU-1325's expired-claim freshness leg measures the SAME fact (is the planner still producing work
right now) on the SAME reader seam. Two private copies of one measured number is the RUFU-466 drift shape: the
clocks would disagree silently and the two lanes would disagree about which planner is alive. `SelfHealing-
Manager.ABANDONED_PLANNING_SESSION_SILENCE_MS` aliases this constant; the value is never changed, only shared.
*/
export const PLANNER_LOG_SILENCE_FLOOR_MS = 40 * 60_000;


export type WorkItemClaimLiveness = "live" | "lapsed" | "unattributed";

/** The minimum the classifier reads. Kept structural so a caller can pass a full `WorkflowWorkItem`, a
 * row from its own fake store, or a projection, without this module caring which. */
export interface WorkItemClaimShape {
  state: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
}

export interface WorkItemClaimLivenessOptions {
  /** Epoch ms. Defaults to `Date.now()`; every caller that matters injects it. */
  now?: number;
  graceMs?: number;
  unattributedFloorMs?: number;
}

/**
 * Classify one claim row. Pure: no I/O, no clock read unless the caller supplies none, no mutation.
 *
 * Only a `running` row can claim liveness at all — `runnable`/`retrying` are due-poll candidates, `held`
 * is blockedReason-owned, and a terminal row owns nothing. Those all answer `live` in the sense the
 * consumers mean ("not this sweep's problem"), which is why the non-`running` branch is first and
 * unconditional rather than a separate verdict word.
 */
export function classifyWorkItemClaimLiveness(
  claim: WorkItemClaimShape,
  options: WorkItemClaimLivenessOptions = {},
): WorkItemClaimLiveness {
  const now = options.now ?? Date.now();
  if (claim.state !== "running") return "live";

  const expiryText = (claim.leaseExpiresAt ?? "").trim();
  if (expiryText !== "") {
    const expiryMs = Date.parse(expiryText);
    /*
    FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6):
    An UNPARSEABLE expiry proves nothing, so it stays `live` and does NOT fall through to the row-clock
    arm. This tightens the first cut: before it, a corrupt expiry plus an old `updated_at` was classified
    `unattributed`, which is the direction this module's own header forbids (`unknown` is never `absent`)
    and which drifted from the delivered candidate scan `listLapsedWorkItemClaims`, where a garbage text
    value can never satisfy `<= bound` and so is never a candidate. One matrix, three consumers: the SQL
    fragment, the row predicate in `core/task-store/work-item-claim-liveness.ts`, and this classifier now
    decide a corrupt timestamp identically, which `work-item-claim-read-predicate-drift.test.ts` pins.
    */
    if (!Number.isFinite(expiryMs)) return "live";
    const graceMs = Math.max(0, options.graceMs ?? WORK_ITEM_CLAIM_LAPSE_GRACE_MS);
    return expiryMs + graceMs <= now ? "lapsed" : "live";
  }

  /*
  No expiry at all. Two very different populations share this shape and they are separated by the row's
  own clock, never by the shared task clock any writer bumps: a claim written minutes ago by a pre-fix
  writer is still defended by its freshness, while one whose row has not been touched since before the
  floor is the abandoned ledger entry the card measured. An unparseable own-clock means abandonment is
  unprovable, so the claim stands.
  */
  const touchedMs = Date.parse((claim.updatedAt || claim.createdAt || "").trim());
  if (!Number.isFinite(touchedMs)) return "live";
  const floorMs = Math.max(0, options.unattributedFloorMs ?? WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS);
  return now - touchedMs >= floorMs ? "unattributed" : "live";
}

/*
FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6):
The windows an OCCUPANCY read is evaluated at, authored in ONE place so no read invents its own lapse
numbers and core, which receives them as arguments, holds no lease policy at all.

THE CLAIM-READ CENSUS — the six reads that consume this decision, and the only place the count is stated.
A call site names itself in this list; it does not declare a number of its own. (An earlier draft of this
card had one comment calling its read "the third of three" and another calling itself "the fourth", because
each was counting the reads its own author had looked at; the grep for `FNXC:WorkItemClaimReadLiveness` is
supposed to return one inventory, not two incompatible ones.)

  1. the armed partition — `hold-release.ts` → `listActiveTaskContinuationTaskIds`, SQL form
     (`workItemClaimOccupancyKeepSql` in `core/task-store/workflow-task-create-ops.ts`);
  2. `seedStrandedPlanReviewContinuation`'s in-transaction idle check, row form
     (`partitionUnclaimedContinuations`, read id `seed-stranded-plan-review`);
  3. `seedWorkspaceCodeReviewContinuationIfIdle`'s in-transaction idle check, the same shared partition
     (read id `seed-workspace-review-continuation`), consumed by the four reseed/reroute lanes that pass
     `claimLiveness`;
  4. `wipAdmissionInLaneWork` (`execution/wip-admission-park.ts`), row form;
  5. the Plan Review pre-check (`plan-review-continuation.ts`), row form, advisory;
  6. the Plan Review capacity-boundary exemption (`hold-release.ts`, `readyAtCapacityBoundary`), row form,
     whose polarity is the OPPOSITE of 1-5 — see the note there.

All six take this same bag because the reads' contract is that they ask "is this card busy" with one closed
vocabulary. A read carrying its own numbers is a second opinion about one row, which is the drift
`work-item-claim-read-predicate-drift.test.ts` exists to refuse.

It is a parameter bag and not a policy owner: the two constants above remain the only numbers in the system,
and no budget, cadence, or lifetime constant enters it.
*/
export function workItemClaimOccupancyWindows(now: Date = new Date()): WorkItemClaimLapseWindows {
  return {
    now: now.toISOString(),
    lapseGraceMs: WORK_ITEM_CLAIM_LAPSE_GRACE_MS,
    unattributedFloorMs: WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS,
  };
}

/** The consumer-facing question: does this row still stand as a liveness claim? */
export function isWorkItemClaimLive(
  claim: WorkItemClaimShape,
  options: WorkItemClaimLivenessOptions = {},
): boolean {
  return classifyWorkItemClaimLiveness(claim, options) === "live";
}

/** The ISO instant a freshly-taken claim should stamp into `lease_expires_at`. */
export function workItemClaimExpiry(nowMs: number = Date.now(), leaseMs: number = WORK_ITEM_CLAIM_LEASE_MS): string {
  return new Date(nowMs + leaseMs).toISOString();
}

/**
 * The stable token the reconciliation stamps into a retired claim's `last_error`. Exported because the
 * matcher that reads it back and the writer that writes it must consume ONE literal — a repeated string
 * on the reading side is the drift AGENTS.md' refusal-ownership rule names.
 */
export const WORK_ITEM_CLAIM_RETIREMENT_PREFIX = "claim-reconciled:";

export function workItemClaimRetirementError(proof: string): string {
  return `${WORK_ITEM_CLAIM_RETIREMENT_PREFIX}${proof}`;
}

/** Is this `last_error` a claim the reconciliation retired, with which proof? */
export function parseWorkItemClaimRetirement(
  lastError: string | null | undefined,
): { proof: string } | null {
  if (!lastError || !lastError.startsWith(WORK_ITEM_CLAIM_RETIREMENT_PREFIX)) return null;
  const proof = lastError.slice(WORK_ITEM_CLAIM_RETIREMENT_PREFIX.length).trim();
  return proof ? { proof } : null;
}
