/*
FNXC:MergeClaimRestartStranding 2026-12-12-15:44 (RUFU-1173):
The end-to-end ratchet for the RUFU-565 incident shape, measured 2026-11-22T23:17Z-23:53Z: an engine
restart 8 s after its own merge claim's last write orphaned the claim (work item
`46e92d2f-...`, task RUFU-565, node=merge, kind=task, state=running, lease_owner=executor:RUFU-565,
lease_expires_at=NULL, attempt=0), the card sat in `in-review` with unmerged commits on
`fusion/rufu-565`, and the host deploy guard counted that row as a live merge forever, so every
HANDOFF DEPLOY request was REFUSED.

The chain that answers this shape is already shipped and pinned elsewhere; this file is the ratchet
for the EXACT combination, which no single shipped test held:
- RUFU-1222 shipped the claim deadline on both claim writers, the holder renewal timer, the ONE pure
  liveness classifier (`workflows/claim-liveness.ts`, whose `unattributed` verdict is exactly the
  RUFU-565 shape: a claim that never carried an expiry, judged by its own row clock), and the named
  closer `reconcile-expired-work-item-claims` (`self-healing/expired-claim-reconciliation.ts`), which
  retires a lapsed or unattributed claim through a compare-and-set with a verified proof, never a
  delete and never a lifecycle write.
- RUFU-1270 gave the host deploy guard its canonical predicate and documented the rules (a)-(d) in
  `docs/deploy-handoff.md`. Rule (d) is this file's consumer case: a running row on a card OUTSIDE a
  terminal lane is a live queue entry the deployer must not demote, and the only demoter is the engine
  sweep named here. The shipped tests covered the NULL-expiry shape (retires clean as `unattributed`)
  and the `unmerged-branch-work` proof (on a lapsed-expiry claim) SEPARATELY, and merge-rearm
  candidacy for a FAILED merge row separately - but nothing pinned
  `nodeId:"merge"` + card `in-review` + `leaseExpiresAt:null` + unmerged branch work through ONE
  sweep run, which is the deploy guard's rule-(d) case.

The harness mirrors `expired-claim-reconciliation.test.ts`'s fake-store shape (local copy; the
production seam is not widened and no second fake-store abstraction is introduced). Two-sided
contract: the dead shape converges to a retired row with the owning lanes named, and a defended or
live claim is NEVER resolved - expiry can kill a claim, it can never kill work.
*/
import { describe, expect, it } from "vitest";
import {
  HUMAN_MERGE_APPROVAL_HOLD_MARKER,
  type Task,
  type WorkflowWorkItem,
} from "@fusion/core";
import {
  reconcileExpiredWorkItemClaims,
  type ExpiredClaimStore,
  type ExpiredClaimSweepResult,
} from "../self-healing/expired-claim-reconciliation.js";
import {
  EXPIRED_CLAIM_SWEEP_NAME,
  WORK_ITEM_CLAIM_LEASE_MS,
  WORK_ITEM_CLAIM_RENEW_INTERVAL_MS,
  WORK_ITEM_CLAIM_STALE_OCCUPANCY_CODE,
  WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS,
  classifyWorkItemClaimLiveness,
} from "../workflows/claim-liveness.js";
import { resolveInertMergeReentryCandidate } from "../executor/merge-rearm-candidate.js";

/*
The incident clock: the claim's last write was 2026-11-22T23:18:32Z and the engine restarted 8 s
later. The ratchet runs the sweep well past both the unattributed floor and the restart, so the
fixed NOW sits hours after the incident; the row's own `updatedAt` is what ages it, per the
classifier's contract (the row clock, never the shared task clock).
*/
const NOW = Date.parse("2026-11-23T06:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

/** The measured RUFU-565 row: a merge-node claim that never carried an expiry, older than the floor. */
function incidentClaim(overrides: Partial<WorkflowWorkItem> = {}): WorkflowWorkItem {
  return {
    id: "46e92d2f-fe6b-43ca-be84-2580a7abf5b0",
    kind: "task",
    taskId: "RUFU-565",
    nodeId: "merge",
    state: "running",
    leaseOwner: "executor:RUFU-565",
    leaseExpiresAt: null,
    attempt: 0,
    updatedAt: iso(NOW - WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS - 1),
    ...overrides,
  } as WorkflowWorkItem;
}

/** The measured card: in the review lane, branch exists, work not merged into the trunk. */
function incidentTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-565",
    column: "in-review",
    branch: "fusion/rufu-565",
    worktree: "/repo/.fusion/worktrees/rufu-565",
    ...overrides,
  } as unknown as Task;
}

function fakeStore(options: { claim?: WorkflowWorkItem; task?: Task } = {}) {
  const row = options.claim === undefined ? incidentClaim() : options.claim;
  const held = options.task === undefined ? incidentTask() : options.task;
  const calls = {
    retired: [] as Array<{ itemId: string; expectedLeaseOwner: string | null; expectedLeaseExpiresAt: string | null; lastError: string }>,
    updated: [] as Array<{ taskId: string; patch: Partial<Task> }>,
    logged: [] as Array<{ taskId: string; summary: string; detail?: string }>,
    audit: [] as Array<{ mutationType: string; metadata: Record<string, unknown> }>,
  };
  const store: ExpiredClaimStore = {
    getSettings: async () => ({}),
    getTask: async () => held,
    getWorkflowWorkItem: async () => row,
    listLapsedWorkItemClaims: async () => [row],
    retireLapsedWorkItemClaim: async (input) => {
      calls.retired.push(input);
      // Mirror the shipped CAS: the retired row leaves `running` as `failed` carrying the proof.
      return { ...(row as WorkflowWorkItem), state: "failed", lastError: input.lastError } as WorkflowWorkItem;
    },
    updateTask: async (taskId, patch) => {
      calls.updated.push({ taskId, patch });
      return held;
    },
    logEntry: async (taskId, summary, detail) => {
      calls.logged.push({ taskId, summary, detail });
    },
    recordRunAuditEvent: async (input) => {
      calls.audit.push(input as { mutationType: string; metadata: Record<string, unknown> });
    },
  };
  const messageStore = {
    sendMessageOnce: async () => ({ message: { id: "msg_1" }, inserted: true }) as never,
  };
  return {
    store,
    calls,
    messageStore,
    probes: [] as string[],
    legs: [] as string[],
  };
}

interface SweepArgs {
  store: ReturnType<typeof fakeStore>;
  live?: boolean;
  legState?: "own-checkout" | "empty-directory" | "missing-directory" | "borrowed-toplevel" | "unmeasurable";
  unmerged?: number | null;
}

/** One pass with every external fact injected: the leg probe, the delivery probe, the clock. */
async function runSweep(args: SweepArgs): Promise<ExpiredClaimSweepResult> {
  const f = args.store;
  f.probes.length = 0;
  f.legs.length = 0;
  return reconcileExpiredWorkItemClaims({
    store: f.store,
    rootDir: "/repo",
    messageStore: f.messageStore as never,
    isTaskExecutionLive: () => args.live === true,
    now: () => NOW,
    inspectLeg: async () => {
      f.legs.push("leg");
      return args.legState ?? "own-checkout";
    },
    probeUnmerged: async (branch) => {
      f.probes.push(branch);
      return args.unmerged === undefined ? null : args.unmerged;
    },
  });
}

describe("the RUFU-565 incident shape converges through the shipped sweep (rule (d) case)", () => {
  it("retires a merge-node claim that survived an engine restart with no deadline and no session", async () => {
    const f = fakeStore();

    const result = await runSweep({ store: f, legState: "own-checkout", unmerged: 2 });

    // The classifier reads exactly this shape as `unattributed` - the pre-restart executor claim.
    expect(classifyWorkItemClaimLiveness(incidentClaim(), { now: NOW })).toBe("unattributed");

    // Convergence: the row leaves `running` with the deciding proof, on the first pass.
    expect(result.outcomes).toContain("retired-requeued");
    expect(result.resolved).toBe(1);

    // The CAS is armed with the exact verified lease shape - here a NULL expiry, the incident's own.
    expect(f.calls.retired).toHaveLength(1);
    expect(f.calls.retired[0]).toMatchObject({
      itemId: "46e92d2f-fe6b-43ca-be84-2580a7abf5b0",
      expectedLeaseOwner: "executor:RUFU-565",
      expectedLeaseExpiresAt: null,
    });
    expect(f.calls.retired[0].lastError).toContain("unmerged-branch-work");

    // The audit row names the incident's every discriminating fact: node, proof, outcome, and the
    // lease shape that made it a candidate (never issued, so never renewed: unattributed, no staleness).
    expect(f.calls.audit).toHaveLength(1);
    expect(f.calls.audit[0].metadata).toMatchObject({
      taskId: "RUFU-565",
      workItemId: "46e92d2f-fe6b-43ca-be84-2580a7abf5b0",
      nodeId: "merge",
      leaseOutcome: "unattributed",
      leaseStalenessMs: null,
      proof: "unmerged-branch-work",
      outcome: "retired-requeued",
      source: "self-healing",
    });

    // The card explains itself and names the owning lanes that now consume the retired row.
    expect(f.calls.logged).toHaveLength(1);
    expect(f.calls.logged[0].summary).toContain(EXPIRED_CLAIM_SWEEP_NAME);
    expect(f.calls.logged[0].summary).toContain("merge");
    expect(f.calls.logged[0].detail).toContain("merge-rearm");
    expect(f.calls.logged[0].detail).toContain("execution-rearm");

    // The delivery proof ran at the card's own branch, not at some other ref.
    expect(f.probes).toContain("fusion/rufu-565");

    /*
    No lifecycle write and no deletion: retiring is the hand-off, so the sweep touches nothing the
    merge door or the card's lane reads. `updateTask` is the sweep's only card-write surface and it
    is reserved for the park; the retirement itself is the store's compare-and-set
    (`retireLapsedWorkItemClaim`), which rewrites the work-item row and never deletes it.
    */
    expect(f.calls.updated).toHaveLength(0);
  });

  it("the retired row is what merge re-entry consumes: stale-claim becomes eligible", () => {
    const reviewColumns = new Set(["in-review"]);
    const irMergeNodeIds = new Set(["merge"]);
    const candidate = (workItems: WorkflowWorkItem[]) => resolveInertMergeReentryCandidate({
      task: { id: "RUFU-565", column: "in-review" } as Task,
      workItems,
      irMergeNodeIds,
      reviewColumns,
      nowMs: NOW,
    });

    // BEFORE the sweep: the dead-shaped running row is a named stale-claim refusal, never a live session.
    expect(candidate([incidentClaim()])).toMatchObject({
      eligible: false,
      reason: WORK_ITEM_CLAIM_STALE_OCCUPANCY_CODE,
    });

    // AFTER the sweep: the CAS leaves the row `failed` on the merge node, which is the state the
    // merge re-entry seam consumes - the same card is now reachable, not a permanent "busy" signal.
    const retired = incidentClaim({ state: "failed", leaseOwner: null, leaseExpiresAt: null });
    expect(candidate([retired])).toMatchObject({
      eligible: true,
      reason: "eligible",
      mergeNodeId: "merge",
    });
  });
});

describe("two-sided negative controls: a defended or live claim is never resolved", () => {
  it("leaves a valid future lease untouched, even on an ancient row (the deploy guard's live case)", async () => {
    const f = fakeStore({
      claim: incidentClaim({
        // Ancient row clock, but the lease is defended into the future: the renewal timer won.
        updatedAt: iso(NOW - 60 * 86_400_000),
        leaseExpiresAt: iso(NOW + WORK_ITEM_CLAIM_RENEW_INTERVAL_MS),
      }),
    });

    const result = await runSweep({ store: f, legState: "own-checkout", unmerged: 2 });

    expect(result.outcomes).toEqual(["lease-renewed"]);
    expect(f.calls.retired).toHaveLength(0);
    expect(f.calls.updated).toHaveLength(0);
    expect(f.calls.logged).toHaveLength(0);
    expect(f.calls.audit).toHaveLength(0);
    expect(f.legs).toHaveLength(0);
    expect(f.probes).toHaveLength(0);
    // And the consumer side reads the same row as a real session, not a stale claim.
    expect(resolveInertMergeReentryCandidate({
      task: { id: "RUFU-565", column: "in-review" } as Task,
      workItems: [incidentClaim({ leaseExpiresAt: iso(NOW + WORK_ITEM_CLAIM_LEASE_MS) })],
      irMergeNodeIds: new Set(["merge"]),
      reviewColumns: new Set(["in-review"]),
      nowMs: NOW,
    })).toMatchObject({ eligible: false, reason: "live-session" });
  });

  it("leaves a live in-process session untouched even when the row shape is the incident's", async () => {
    const f = fakeStore();

    const result = await runSweep({ store: f, live: true, legState: "own-checkout", unmerged: 2 });

    expect(result.outcomes).toEqual(["live-session"]);
    expect(f.calls.retired).toHaveLength(0);
    expect(f.calls.updated).toHaveLength(0);
    expect(f.calls.logged).toHaveLength(0);
    expect(f.calls.audit).toHaveLength(0);
    // The strongest leg runs first: no git fact is even taken behind a live session.
    expect(f.legs).toHaveLength(0);
    expect(f.probes).toHaveLength(0);
  });

  it("never resolves a held row carrying the human-merge marker - that hold has its own owner", async () => {
    const heldRow = incidentClaim({
      state: "held",
      leaseOwner: null,
      blockedReason: `${HUMAN_MERGE_APPROVAL_HOLD_MARKER}:operator`,
    });

    // Sweep side: a non-running row is not this sweep's problem even if a scan hands it over.
    const f = fakeStore({ claim: heldRow });
    const result = await runSweep({ store: f, legState: "own-checkout", unmerged: 2 });
    expect(result.resolved).toBe(0);
    expect(f.calls.retired).toHaveLength(0);
    expect(f.calls.updated).toHaveLength(0);
    expect(f.probes).toHaveLength(0);

    // Consumer side: the held row is answered by its own named owner, never by merge re-entry.
    expect(resolveInertMergeReentryCandidate({
      task: { id: "RUFU-565", column: "in-review" } as Task,
      workItems: [heldRow],
      irMergeNodeIds: new Set(["merge"]),
      reviewColumns: new Set(["in-review"]),
      nowMs: NOW,
    })).toMatchObject({ eligible: false, reason: "human-merge-hold" });
  });

  it("keeps the incident shape a candidate and never reads row age as a selector", async () => {
    /*
    The same row, one day younger and one day older, is the SAME candidate: the unattributed verdict
    reads the row's own clock against the floor only, and a younger row is defended by its freshness
    (the pre-fix writer shape mid-session must not be killed by the clock alone).
    */
    expect(classifyWorkItemClaimLiveness(incidentClaim(), { now: NOW })).toBe("unattributed");
    expect(classifyWorkItemClaimLiveness(
      incidentClaim({ updatedAt: iso(NOW - WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS + 60_000) }),
      { now: NOW },
    )).toBe("live");
    expect(classifyWorkItemClaimLiveness(
      incidentClaim({ updatedAt: iso(NOW - 30 * 86_400_000) }),
      { now: NOW },
    )).toBe("unattributed");
  });
});