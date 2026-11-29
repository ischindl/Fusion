import { expect } from "vitest";
import { WORK_ITEM_CLAIM_LAPSE_GRACE_MS, WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS } from "../workflows/claim-liveness.js";

/*
FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6):
ONE matcher for "this call site asked its claim read the lease question", so a test that verifies a seed's
input cannot accidentally stop verifying that the seed is lease-aware.

Why the windows are asserted rather than ignored: `toHaveBeenCalledWith` is arity-exact, so every call site
that gained the option had to update its assertion anyway. Asserting `expect.anything()` would have made
those edits silent no-ops; asserting the shared pair means a claim read that drops back to lease-blind
fails the test of whatever lane happens to cover it, which is the drift this card must not reintroduce.
The clock is `expect.any(String)` because the windows are read-time values — pinning an instant would
assert a stopwatch, not a contract.

The numbers come from the module that owns them, never restated here.
*/
export const claimOccupancyWindows = expect.objectContaining({
  now: expect.any(String),
  lapseGraceMs: WORK_ITEM_CLAIM_LAPSE_GRACE_MS,
  unattributedFloorMs: WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS,
});

/** The second argument every lease-aware conditional seed receives. */
export const leaseAwareClaimOccupancy = expect.objectContaining({ claimLiveness: claimOccupancyWindows });
