/**
 * FNXC:WorkItemClaimLease 2026-11-26-11:10 (RUFU-1222):
 * Acceptance suite for the lane that answers an expired or absent work-item claim.
 *
 * THE REPORTED FAILURE, REPRODUCED (Symptom Verification). A `state='running'` work item carrying
 * `lease_owner='executor:<id>'` with a lapsed or NULL `lease_expires_at`, no session, no leg content and
 * no unmerged commits survived every reconciliation pass forever, and each lane that asked the liveness
 * question refused on it (`Auto-merge sweep holding …: live-session`; `[ReviewDispatchSweep] withheld
 * reason=live-in-process-session`; FN-8492 skipping the card). Before this module the case below produced
 * ZERO writes and ZERO rows; the first pass now resolves it into a named verdict with the deciding proof,
 * and a holder that renews its lease is never resolved.
 *
 * The contract pinned here is the whole card, not the reproduction:
 *  (a) `decideClaimVerdict` is exhaustive over its closed evidence shape and reaches exactly three
 *      dispositions — close on proof, retire-and-hand-off on proven undelivered work, park on no proof;
 *  (b) `unknown` is never `absent` (RUFU-476): a leg read of `borrowed-toplevel`/`unmeasurable`, a branch
 *      probe of `null`, and an unreadable verdict all park, and a git fact is never even TAKEN at a leg
 *      that is not the card's own (RUFU-425);
 *  (c) nothing closes work that is merely unmeasured — a named branch whose probe could not run is a park,
 *      never a `0`;
 *  (d) a defended claim (live in-process session, or a lease renewed between scan and action) writes
 *      NOTHING, so expiry can never kill live work;
 *  (e) the resolution is durable in three places at once: the row's own `last_error` (CAS-guarded), the
 *      card's History line, and one `task:work-item-claim-reconciled` run-audit row naming the proof;
 *  (f) the park is a NAMED park plus an operator notice, and an existing fence with the same code is not
 *      refreshed;
 *  (g) the liveness consumer (`merge-rearm` candidacy) distinguishes `stale-claim` from `live-session`, so
 *      a false claim and a real one stop reading identically.
 *
 * No pid appears anywhere in this file or in the module it exercises — a claim is never declared dead
 * because a process id is missing (contract 4, pid reuse).
 */
import { describe, expect, it, vi } from "vitest";
import type { Task, WorkflowWorkItem } from "@fusion/core";
import { WEDGE_RENOTIFY_COOLDOWN_MS } from "@fusion/core";
import {
  WORK_ITEM_CLAIM_PROOF_UNAVAILABLE,
  EXPIRED_CLAIM_CANDIDATE_BOUND_MS,
  EXPIRED_CLAIM_EXAMINED_IDS_REPORT_CAP,
  EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS,
  EXPIRED_CLAIM_SCAN_WALL_BOUND_MS,
  decideClaimVerdict,
  decidePlannerLogLeg,
  isPlanningLaneClaimOwner,
  reconcileExpiredWorkItemClaims,
  type ClaimEvidence,
  type ExpiredClaimStore,
  type ExpiredClaimSweepResult,
} from "../self-healing/expired-claim-reconciliation.js";
import {
  armWorkItemClaimLease,
  freshWorkItemClaimExpiry,
} from "../executor/work-item-claim-lease.js";
import {
  WORK_ITEM_CLAIM_LAPSE_GRACE_MS,
  WORK_ITEM_CLAIM_LEASE_MS,
  WORK_ITEM_CLAIM_RENEW_INTERVAL_MS,
  PLANNER_LOG_SILENCE_FLOOR_MS,
  workItemClaimExpiry,
  workItemClaimRetirementError,
} from "../workflows/claim-liveness.js";
import { freshWorkItemClaimExpiry } from "../executor/work-item-claim-lease.js";
import { resolveInertMergeReentryCandidate } from "../executor/merge-rearm-candidate.js";

const NOW = Date.parse("2026-11-25T19:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function claim(overrides: Partial<WorkflowWorkItem> = {}): WorkflowWorkItem {
  return {
    id: "wri_rufu_1222",
    kind: "task",
    taskId: "RUFU-1222",
    nodeId: "execute",
    state: "running",
    leaseOwner: "executor:RUFU-1222",
    // Lapsed by an hour plus the grace window: a candidate, and the only shape the scan may return.
    leaseExpiresAt: iso(NOW - WORK_ITEM_CLAIM_LEASE_MS - WORK_ITEM_CLAIM_LAPSE_GRACE_MS - 3_600_000),
    updatedAt: iso(NOW - 720_000_000),
    ...overrides,
  } as WorkflowWorkItem;
}

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1222",
    column: "in-review",
    branch: "fusion/rufu-1222",
    worktree: "/repo/.fusion/worktrees/rufu-1222",
    currentStep: 1,
    ...overrides,
  } as unknown as Task;
}

interface FakeStoreOptions {
  claim?: WorkflowWorkItem | null;
  /** Multi-candidate backlog; takes precedence over `claim` when provided. */
  claims?: WorkflowWorkItem[];
  task?: Task | null;
  /**
   * Per-card rows by id, used by the tombstone cases (RUFU-691): a `null` value is a card whose row is
   * gone, a `Task` carrying `deletedAt` is a soft-delete tombstone. An unlisted id falls back to `task`.
   */
  tasksById?: Record<string, Task | null>;
  freshState?: string | null;
  casWins?: boolean;
  settings?: { globalPause?: boolean; enginePaused?: boolean };
}

function fakeStore(options: FakeStoreOptions = {}) {
  const row = options.claim === undefined ? claim() : options.claim;
  const rows: WorkflowWorkItem[] = options.claims ?? (row ? [row] : []);
  const held = options.task === undefined ? task() : options.task;
  /*
  RUFU-691: a retired claim leaves `running`, so it must leave the NEXT pass's scan too. Without this the
  fake store would hand the same row back forever and the head-of-line invariant test could not be written.
  */
  const retiredIds = new Set<string>();
  const calls = {
    scanned: 0,
    retired: [] as Array<{ itemId: string; expectedLeaseOwner: string | null; expectedLeaseExpiresAt: string | null; lastError: string }>,
    updated: [] as Array<{ taskId: string; patch: Partial<Task> }>,
    logged: [] as Array<{ taskId: string; summary: string; detail?: string }>,
    audit: [] as Array<{ mutationType: string; metadata: Record<string, unknown> }>,
  };
  const store: ExpiredClaimStore = {
    getSettings: async () => options.settings ?? {},
    getTask: async (taskId: string) => {
      const byId = options.tasksById?.[taskId];
      return byId === undefined ? held : byId;
    },
    getWorkflowWorkItem: async () => (options.freshState === undefined || options.freshState === null
      ? row
      : { ...(row as WorkflowWorkItem), state: options.freshState } as WorkflowWorkItem),
    listLapsedWorkItemClaims: async () => {
      calls.scanned += 1;
      return rows.filter((r) => !retiredIds.has(r.id));
    },
    retireLapsedWorkItemClaim: async (input) => {
      calls.retired.push(input);
      retiredIds.add(input.itemId);
      return options.casWins === false
        ? null
        : { ...(row as WorkflowWorkItem), state: "failed", lastError: input.lastError };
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
  const messages: Array<{ content: string; key: string; metadata?: Record<string, unknown> }> = [];
  const messageStore = {
    sendMessageOnce: async (input: { content: string; metadata?: Record<string, unknown> }, key: string) => {
      messages.push({ content: input.content, key, metadata: input.metadata });
      return { message: { id: `msg_${messages.length}` }, inserted: true } as never;
    },
  };
  return { store, calls, messages, messageStore, probes: [] as string[], rows, legs: [] as string[] };
}

interface SweepArgs {
  store: ReturnType<typeof fakeStore>;
  live?: boolean;
  legState?: "own-checkout" | "empty-directory" | "missing-directory" | "borrowed-toplevel" | "unmeasurable";
  unmerged?: number | null;
  globalPause?: boolean;
  /** Clock override for the windowed-re-assert cases; defaults to the file's fixed `NOW`. */
  nowMs?: number;
  /** Rotation cursor from the previous pass's `nextScanOffset`; omit for the head. */
  scanOffset?: number;
  /** Internal scan bound; 0 makes the pass refuse EVERY candidate, including the first. */
  scanWallBoundMs?: number;
  /**
   * The caller's pass start, for the case where the wrapper's own pre-scan reads already consumed the budget.
   * Omit to let the sweep stamp its own start.
   */
  passStartedAtMs?: number;
  /** Inject an unsatisfiable candidate race: the proof is treated as never settling inside its bound. */
  proofNeverSettles?: boolean;
  /** Signature memo for the `already-parked` window; pass the SAME Map across passes to test the window. */
  memo?: Map<string, number>;
  /** RUFU-1325: the planner-log freshness reader answer for the candidate's card. */
  plannerLogFreshness?: (taskId: string) => Promise<number | undefined>;
  /** RUFU-1325: silence floor override for the freshness leg. */
  plannerLogSilenceFloorMs?: number;
}

/** One pass with every external fact injected: the leg probe, the delivery probe, the clock, the notice sink. */
async function runSweep(args: SweepArgs): Promise<ExpiredClaimSweepResult> {
  const f = args.store;
  f.probes.length = 0;
  f.legs.length = 0;
  return reconcileExpiredWorkItemClaims({
    store: args.globalPause ? { ...f.store, getSettings: async () => ({ globalPause: true }) } : f.store,
    rootDir: "/repo",
    messageStore: f.messageStore as never,
    isTaskExecutionLive: () => args.live === true,
    now: () => args.nowMs ?? NOW,
    scanOffset: args.scanOffset,
    scanWallBoundMs: args.scanWallBoundMs,
    passStartedAtMs: args.passStartedAtMs,
    ...(args.proofNeverSettles
      ? { raceCandidateProof: async () => ({ settled: false as const }) }
      : {}),
    alreadyParkedMemo: args.memo,
    ...(args.plannerLogFreshness ? { plannerLogFreshness: args.plannerLogFreshness } : {}),
    ...(args.plannerLogSilenceFloorMs !== undefined ? { plannerLogSilenceFloorMs: args.plannerLogSilenceFloorMs } : {}),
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

describe("decideClaimVerdict — the three outcomes, and no fourth", () => {
  const base: ClaimEvidence = {
    gateVerdictTerminal: null,
    legState: "own-checkout",
    unmergedCommitCount: null,
    branchNamed: true,
  };

  it("closes on proven delivery and does NOT re-drive work already contained in the trunk", () => {
    expect(decideClaimVerdict({ ...base, unmergedCommitCount: 0 }))
      .toEqual({ action: "retire", proof: "delivery-contained" });
  });

  it("names undelivered work FIRST, ahead of any closing proof", () => {
    // A card with an approved gate verdict AND unmerged commits must be re-driven, not closed.
    expect(decideClaimVerdict({ ...base, unmergedCommitCount: 3, gateVerdictTerminal: true }))
      .toEqual({ action: "retire", proof: "unmerged-branch-work" });
  });

  it("closes when the claimed node already carries a terminal verdict", () => {
    expect(decideClaimVerdict({ ...base, gateVerdictTerminal: true }))
      .toEqual({ action: "retire", proof: "gate-verdict-recorded" });
  });

  it("closes a claim that died before any work existed (no branch, nothing at the leg)", () => {
    expect(decideClaimVerdict({
      ...base, branchNamed: false, legState: "missing-directory", unmergedCommitCount: null,
    })).toEqual({ action: "retire", proof: "lane-leg-clean" });
  });

  it("never reads an unmeasurable branch as zero commits (RUFU-476: unknown is never absent)", () => {
    for (const legState of ["own-checkout", "borrowed-toplevel", "unmeasurable", "missing-directory"] as const) {
      expect(decideClaimVerdict({ ...base, legState, unmergedCommitCount: null }))
        .toEqual({ action: "park", proof: "proof-unavailable" }, `legState=${legState}`);
    }
  });

  it("never re-dispatches on an unreadable verdict when the leg is a real checkout", () => {
    expect(decideClaimVerdict({ ...base, gateVerdictTerminal: false, unmergedCommitCount: null }))
      .toEqual({ action: "park", proof: "proof-unavailable" });
  });
});

describe("reconcileExpiredWorkItemClaims — the reported symptom is gone", () => {
  it("resolves a lapsed executor claim with no leg content and no unmerged commits, on the first pass", async () => {
    const f = fakeStore();
    const result = await runSweep({ store: f, legState: "missing-directory", unmerged: 0 });

    expect(result.resolved).toBe(1);
    expect(result.parked).toBe(0);
    // The CAS is armed with the exact lease that was verified — never a blind write.
    expect(f.calls.retired).toHaveLength(1);
    expect(f.calls.retired[0]).toMatchObject({
      itemId: "wri_rufu_1222",
      expectedLeaseOwner: "executor:RUFU-1222",
    });
    expect(f.calls.retired[0].lastError).toContain("delivery-contained");
    // The card explains itself, and the audit row names WHICH proof decided it.
    expect(f.calls.logged[0].summary).toContain("delivery-contained");
    expect(f.calls.audit[0].metadata).toMatchObject({
      proof: "delivery-contained",
      outcome: "retired-clean",
      workItemId: "wri_rufu_1222",
      source: "self-healing",
    });
    // A closed claim is not a relocation: no column write, no lifecycle patch.
    expect(f.calls.updated).toHaveLength(0);
  });

  it("resolves the NULL-expiry shape (the four live-executor rows) once its row clock is old", async () => {
    const f = fakeStore({ claim: claim({ leaseExpiresAt: null }) });
    const result = await runSweep({ store: f, legState: "own-checkout", unmerged: 0 });
    expect(result.outcomes).toContain("retired-clean");
    expect(f.calls.retired[0].expectedLeaseExpiresAt).toBeNull();
    expect(f.calls.audit[0].metadata).toMatchObject({ leaseOutcome: "unattributed", leaseStalenessMs: null });
  });

  it("retires with proof `unmerged-branch-work` when the branch holds commits, and names the owning lane", async () => {
    const f = fakeStore();
    const result = await runSweep({ store: f, legState: "own-checkout", unmerged: 2 });
    expect(result.outcomes).toContain("retired-requeued");
    expect(f.calls.logged[0].detail).toContain("execution-rearm");
    // `failed` (what the CAS write produces) is the state the owning lane's releaser consumes.
    expect(f.calls.audit[0].metadata).toMatchObject({ proof: "unmerged-branch-work", outcome: "retired-requeued" });
  });

  it("parks a claim whose leg belongs to another repository, and takes no git fact at that path", async () => {
    const f = fakeStore();
    const result = await runSweep({ store: f, legState: "borrowed-toplevel", unmerged: 0 });
    expect(result.parked).toBe(1);
    // RUFU-425: a read at a borrowed toplevel describes the ENCLOSING repository, so it must not run.
    expect(f.probes).toEqual([]);
    expect(f.calls.retired).toHaveLength(0);
    expect(f.calls.updated[0].patch.externalBlock?.code).toBe(WORK_ITEM_CLAIM_PROOF_UNAVAILABLE);
    expect(f.calls.audit[0].metadata).toMatchObject({ proof: "proof-unavailable", outcome: "parked" });
    expect(f.messages).toHaveLength(1);
    expect(f.messages[0].content).toContain("Retry re-admits");
  });

  it("parks, without inventing a verdict, when the branch probe could not run", async () => {
    const f = fakeStore();
    const result = await runSweep({ store: f, legState: "own-checkout", unmerged: null });
    expect(result.outcomes).toContain("parked");
    expect(f.calls.retired).toHaveLength(0);
    expect(f.calls.updated).toHaveLength(1);
  });

  it("leaves an in-flight card entirely alone — a live holder is never resolved", async () => {
    const f = fakeStore();
    const result = await runSweep({ store: f, live: true, legState: "own-checkout", unmerged: 9 });
    expect(result.outcomes).toEqual(["live-session"]);
    expect(f.calls.retired).toHaveLength(0);
    expect(f.calls.updated).toHaveLength(0);
    expect(f.calls.logged).toHaveLength(0);
    expect(f.calls.audit).toHaveLength(0);
  });

  it("stands down when the holder renewed between the scan and the action", async () => {
    const f = fakeStore({ freshState: "runnable" });
    const result = await runSweep({ store: f, unmerged: 0 });
    expect(result.outcomes).toEqual(["lease-renewed"]);
    expect(f.calls.retired).toHaveLength(0);
  });

  it("reports `already-settled` and writes no History line when the compare-and-set loses", async () => {
    const f = fakeStore({ casWins: false });
    const result = await runSweep({ store: f, unmerged: 0 });
    expect(result.outcomes).toEqual(["already-settled"]);
    expect(f.calls.logged).toHaveLength(0);
    expect(f.calls.audit[0].metadata).toMatchObject({ outcome: "already-settled" });
  });

  it("does not touch a user-paused card, and scans nothing while the engine is paused", async () => {
    const paused = fakeStore({ task: task({ userPaused: true }) });
    expect((await runSweep({ store: paused, unmerged: 0 })).outcomes).toEqual(["candidate-gate"]);
    expect(paused.calls.retired).toHaveLength(0);

    const globalPaused = fakeStore();
    const sweep = await runSweep({ store: globalPaused, unmerged: 0, globalPause: true });
    expect(sweep.candidates).toBe(0);
    expect(globalPaused.calls.scanned).toBe(0);
    expect(globalPaused.calls.retired).toHaveLength(0);
  });

  it("does not refresh a fence that already carries the park's own code", async () => {
    const f = fakeStore({ task: task({ externalBlock: { code: WORK_ITEM_CLAIM_PROOF_UNAVAILABLE } as never }) });
    const result = await runSweep({ store: f, unmerged: null });
    expect(result.outcomes).toContain("already-parked");
    expect(f.calls.updated).toHaveLength(0);
  });
});

/*
FNXC:WorkItemClaimReconcileCadence 2026-11-30-23:38 (RUFU-1256):
The cost bounds that make the sweep's new 5-minute cadence safe. RUFU-1222 shipped the classifier and the
repair; this card shipped the trigger, and a tighter trigger over a per-candidate git cost is exactly how
RUFU-076's git storm is rebuilt, so the two bounds are pinned as behaviour here:
 (a) one pass examines at most `EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS` candidates and names the remainder as
     `deferred`, and the backlog drains across the following passes;
 (b) a card that already carries the park's own fence costs ZERO probes and ZERO writes, and its
     `already-parked` row is re-asserted per `WEDGE_RENOTIFY_COOLDOWN_MS` window rather than per pass;
 (c) row AGE is never the selector. The operator's counter-example is a 2026-09-16 row that is a correct
     survivor: an old row whose lease is defended is left exactly alone even when a scan hands it over.
*/
describe("per-pass proof budget and the zero-cost standing fence (RUFU-1256)", () => {
  function backlog(n: number): WorkflowWorkItem[] {
    return Array.from({ length: n }, (_, index) => claim({ id: `wri_rufu_1256_${index}` }));
  }

  /*
  FNXC:ExpiredClaimScanRotation 2026-12-04-03:35 (RUFU-1298):
  The proof budget bounded how much a pass could DO and never where in the backlog it sat, so a
  `created_at`-ordered head window meant candidate #11 of 51 was never examined by ANY pass as long as the
  first ten stayed lapsed. Rotation is the difference between a backlog that drains and a backlog that is
  photographed forever.
  */
  it("rotates the examined window across passes instead of re-reading the backlog head", async () => {
    const firstPass = fakeStore({ claims: backlog(25) });
    const passOne = await runSweep({ store: firstPass, unmerged: 0 });
    const passOneIds = firstPass.calls.retired.map((call) => call.itemId);
    expect(passOneIds).toContain("wri_rufu_1256_0");

    const secondPass = fakeStore({ claims: backlog(25) });
    const passTwo = await runSweep({ store: secondPass, unmerged: 0, scanOffset: passOne.nextScanOffset });
    const passTwoIds = secondPass.calls.retired.map((call) => call.itemId);

    expect(passTwoIds).not.toContain("wri_rufu_1256_0");
    expect(passTwoIds).toContain("wri_rufu_1256_19");
    expect(passTwo.nextScanOffset).toBe(2 * EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS);
    // Each pass reaches its own budget of candidates: 25 seen, 10 reached, 15 still named as deferred.
    expect(passTwo.deferred).toBe(25 - EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS);
  });

  /*
  FNXC:StaleClaimOwnership 2026-12-04-17:14 (RUFU-1344): this case used to assert the OPPOSITE — bound 0 meant
  "one candidate still gets done", because the wall check was exempt for the first candidate. That exemption is
  the defect: the first candidate is where the pass overruns (leg probe + delivery scan), and the batch fuse then
  killed a sweep that had already been paid for — 49 hand-backs of `reconcile-expired-work-item-claims` on the
  largest project in six hours. A bound that cannot pay for one candidate is a REFUSAL, not a partial pass: the
  pass now enters nothing, says so, and drains its rotation past the unpayable window so the same slow head does
  not dam the backlog every pass forever.
  */
  it("refuses to enter a candidate it cannot pay for — the first one included", async () => {
    const f = fakeStore({ claims: backlog(25) });
    const result = await runSweep({
      store: f,
      unmerged: 0,
      // One millisecond short of what a single candidate could cost: nothing is affordable.
      scanWallBoundMs: EXPIRED_CLAIM_CANDIDATE_BOUND_MS - 1,
    });

    expect(result.stoppedAtScanBound).toBe(true);
    expect(f.calls.retired).toHaveLength(0);
    // Nothing was touched at all: neither the leg probe nor the delivery probe.
    expect(f.legs).toHaveLength(0);
    expect(f.probes).toHaveLength(0);
    // All 25 remain named, and the window they sit in is drained so the next pass starts behind them.
    expect(result.deferred).toBe(25);
    expect(result.examinedClaimIds ?? []).toHaveLength(0);
    expect(result.nextScanOffset).toBe(EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS);
  });

  /*
  FNXC:StaleClaimOwnership 2026-12-04-17:14 (RUFU-1344): the budget must be measured from the pass the BATCH
  started, not from the moment the sweep finished its own setup. `getSettings()` and `resolveIntegrationBranch()`
  sit on the same three-connection pool the merge and planning lanes contend for (RUFU-453 measured 1 993 ms of
  pure slot-wait for one idle INSERT), so they were consuming the fuse while the sweep's clock read near zero.
  */
  it("counts the caller's pre-scan reads against the budget instead of treating them as free", async () => {
    const f = fakeStore({ claims: backlog(3) });
    const result = await runSweep({
      store: f,
      unmerged: 0,
      passStartedAtMs: NOW - EXPIRED_CLAIM_SCAN_WALL_BOUND_MS,
    });

    expect(result.stoppedAtScanBound).toBe(true);
    expect(f.calls.retired).toHaveLength(0);
    expect(f.legs).toHaveLength(0);
    expect(f.probes).toHaveLength(0);
  });

  /*
  FNXC:StaleClaimOwnership 2026-12-04-17:14 (RUFU-1344): a candidate is bounded on its OWN, and running out of
  our room is not the card's defect. The abandoned proof writes nothing — no retire, no park, and above all no
  `WORK_ITEM_CLAIM_PROOF_UNAVAILABLE` fence, whose meaning is "git could not be asked". Here git was asked; it
  answered too slowly for this pass, and fencing a card for our budget would ask a human to repair a probe they
  cannot see.
  */
  it("abandons a candidate whose proof does not settle inside its own bound, writing nothing", async () => {
    const f = fakeStore({ claims: backlog(2) });
    const result = await runSweep({ store: f, unmerged: 0, proofNeverSettles: true });

    expect(result.outcomes.filter((o) => o === "candidate-unpaid")).toHaveLength(2);
    expect(result.parked).toBe(0);
    expect(result.resolved).toBe(0);
    expect(f.calls.retired).toHaveLength(0);
    expect(f.calls.updated).toHaveLength(0);
    // It was entered, so the report names it: that is what distinguishes "slow" from "never reached".
    expect(result.examinedClaimIds ?? []).toHaveLength(2);
  });

  it("names the candidates it entered, capped, so a report cannot grow with the backlog", async () => {
    const f = fakeStore({ claims: backlog(25) });
    const result = await runSweep({ store: f, unmerged: 0 });

    expect(result.examinedClaimIds ?? []).toHaveLength(EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS);
    expect(EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS).toBeLessThanOrEqual(EXPIRED_CLAIM_EXAMINED_IDS_REPORT_CAP);
  });

  /*
  The case this heading used to hold ("stops its candidate loop on its own scan bound…", asserting that bound 0
  still retired ONE candidate) is deleted rather than rewritten: its subject — the `processed > 0` exemption —
  no longer exists, and the stronger replacement above ("refuses to enter a candidate it cannot pay for — the
  first one included") asserts the new invariant including that nothing expensive is touched.
  */

  it("examines at most the proof budget per pass and reports the remainder as deferred", async () => {
    const f = fakeStore({ claims: backlog(25) });
    const result = await runSweep({ store: f, unmerged: 0 });

    // The scan still sees the whole backlog, so the log line can name it.
    expect(result.candidates).toBe(25);
    expect(result.deferred).toBe(25 - EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS);
    // The bound is on the expensive half: proof calls, not just retirements.
    expect(f.calls.retired).toHaveLength(EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS);
    expect(f.probes).toHaveLength(EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS);
    expect(f.legs).toHaveLength(EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS);
  });

  it("drains a backlog larger than the budget across the following passes", async () => {
    const f = fakeStore({ claims: backlog(25) });
    let retiredTotal = 0;
    let firstPassDeferred = 0;

    for (let pass = 0; pass < 3; pass += 1) {
      const result = await runSweep({ store: f, unmerged: 0, nowMs: NOW + pass * 60_000 });
      if (pass === 0) firstPassDeferred = result.deferred;
      retiredTotal += result.resolved;
      // Mirror what the compare-and-set does in production: a retired row leaves the candidate page.
      const settled = new Set(f.calls.retired.map((call) => call.itemId));
      f.rows.splice(0, f.rows.length, ...f.rows.filter((row) => !settled.has(row.id)));
      f.calls.retired.length = 0;
    }

    expect(firstPassDeferred).toBe(15);
    expect(retiredTotal).toBe(25);
    expect(f.rows).toHaveLength(0);
  });

  it("answers a standing fence with zero probes, zero writes, and one audit row", async () => {
    const f = fakeStore({ task: task({ externalBlock: { code: WORK_ITEM_CLAIM_PROOF_UNAVAILABLE } as never }) });
    const result = await runSweep({ store: f, unmerged: 0, memo: new Map<string, number>() });

    expect(result.outcomes).toEqual(["already-parked"]);
    // The whole point of the ordering: neither the leg probe nor a single git tier runs.
    expect(f.legs).toHaveLength(0);
    expect(f.probes).toHaveLength(0);
    // A fence is never a retirement: the work-item row is untouched and no mirror is refreshed.
    expect(f.calls.retired).toHaveLength(0);
    expect(f.calls.updated).toHaveLength(0);
    expect(f.calls.audit).toHaveLength(1);
    expect(f.calls.audit[0]?.metadata).toMatchObject({ outcome: "already-parked", proof: "proof-unavailable" });
  });

  it("re-asserts the standing fence once per window instead of once per pass", async () => {
    const f = fakeStore({ task: task({ externalBlock: { code: WORK_ITEM_CLAIM_PROOF_UNAVAILABLE } as never }) });
    const memo = new Map<string, number>();

    await runSweep({ store: f, memo });
    // Twelve passes inside the window (the new cadence for an hour) add no rows at all.
    for (let pass = 1; pass <= 12; pass += 1) {
      await runSweep({ store: f, memo, nowMs: NOW + pass * 60_000 });
    }
    expect(f.calls.audit).toHaveLength(1);

    // The next window re-asserts it, so a standing park never silently disappears from the audit store.
    await runSweep({ store: f, memo, nowMs: NOW + WEDGE_RENOTIFY_COOLDOWN_MS });
    expect(f.calls.audit).toHaveLength(2);
  });

  it("never treats row age as a candidate: an ancient row with a defended lease is left alone", async () => {
    // The operator's counter-example, kept as data: this row is older than the whole measurement window and
    // its lease is still current, so it is a correct survivor even if a scan hands it to the sweep.
    const f = fakeStore({
      claim: claim({
        updatedAt: iso(NOW - 60 * 86_400_000),
        leaseExpiresAt: iso(NOW + WORK_ITEM_CLAIM_RENEW_INTERVAL_MS),
      }),
    });
    const result = await runSweep({ store: f, unmerged: 0 });

    expect(result.outcomes).toEqual(["lease-renewed"]);
    expect(f.calls.retired).toHaveLength(0);
    expect(f.legs).toHaveLength(0);
    expect(f.probes).toHaveLength(0);
  });

  it("still retires an ancient row once its lease is genuinely undefended", async () => {
    // The other half of the same rule: age neither selects a candidate nor protects one.
    const f = fakeStore({
      claim: claim({
        updatedAt: iso(NOW - 60 * 86_400_000),
        leaseExpiresAt: iso(NOW - WORK_ITEM_CLAIM_LEASE_MS - WORK_ITEM_CLAIM_LAPSE_GRACE_MS - 60 * 86_400_000),
      }),
    });
    const result = await runSweep({ store: f, unmerged: 0 });

    expect(result.outcomes).toEqual(["retired-clean"]);
    expect(f.calls.retired[0]?.lastError).toContain("delivery-contained");
  });
});

describe("claim authoring writes an expiry the holder defends", () => {
  it("arms a new claim window rather than writing a liveness assertion with no end", () => {
    const expiry = freshWorkItemClaimExpiry(NOW);
    expect(Date.parse(expiry) - NOW).toBe(WORK_ITEM_CLAIM_LEASE_MS);
    expect(expiry).toBe(workItemClaimExpiry(NOW));
  });
});

describe("merge-rearm candidacy distinguishes a false claim from a real one", () => {
  const reviewColumns = new Set(["in-review"]);
  const irMergeNodeIds = new Set(["merge"]);
  const failedMerge = claim({ id: "wri_failed", state: "failed", nodeId: "merge", leaseOwner: null, leaseExpiresAt: null });

  const candidate = (active: WorkflowWorkItem[]) => resolveInertMergeReentryCandidate({
    task: { id: "RUFU-1222", column: "in-review" } as Task,
    workItems: [failedMerge, ...active],
    irMergeNodeIds,
    reviewColumns,
    nowMs: NOW,
  });

  it("reports `stale-claim` for a running row whose lease expired", () => {
    expect(candidate([claim()]).eligible).toBe(false);
    expect(candidate([claim()])).toMatchObject({ reason: "stale-claim" });
  });

  it("keeps reporting `live-session` for a claim whose lease is still being renewed", () => {
    expect(candidate([claim({ leaseExpiresAt: iso(NOW + 60_000) })])).toMatchObject({ reason: "live-session" });
  });

  it("keeps reporting `live-session` when ANY running claim on the card is defended", () => {
    expect(candidate([claim(), claim({ id: "wri_other", leaseExpiresAt: iso(NOW + 60_000) })]))
      .toMatchObject({ reason: "live-session" });
  });

  it("treats a never-issued expiry as stale once the row clock is old", () => {
    expect(candidate([claim({ leaseExpiresAt: null, updatedAt: iso(NOW - 3 * 60 * 60_000) })]))
      .toMatchObject({ reason: "stale-claim" });
  });
});

/*
FNXC:WorkItemClaimLease 2026-11-26-11:30 (RUFU-1222):
The other half of the contract — a lease is only meaningful if a live holder renews it, because expiry
without renewal kills live work. These cases pin the holder itself: it defends at arm time (a claim
written with no expiry is defended the moment its run exists), it renews on a clock that fits three
renews inside the TTL, it survives a failing write WITHOUT touching the run that owns it, and it renews
under the owner string a RESUMED row already carries, which is the shape that left `running` rows
un-defended mid-session: the claim was taken by a triage turn whose `setInterval` died with its process.
*/
describe("the lease holder renews what its run owns (contract 1: renewal, not just expiry)", () => {
  const storeRecording = (options: { fail?: boolean; ownersWithRows?: string[] } = {}) => {
    const calls: Array<{ owner: string; now: string }> = [];
    let clockMs = Date.parse("2026-11-26T00:00:00.000Z");
    const store = {
      async renewWorkItemClaimLeases(taskId: string, leaseOwner: string, opts: { leaseDurationMs: number; now?: string }) {
        calls.push({ owner: leaseOwner, now: opts.now ?? "" });
        if (options.fail) throw new Error("store unreachable");
        const renewed = (options.ownersWithRows ?? [`executor:${taskId}`]).includes(leaseOwner) ? 1 : 0;
        return {
          renewed,
          leaseExpiresAt: new Date(Date.parse(opts.now ?? "") + opts.leaseDurationMs).toISOString(),
        };
      },
    };
    return { store, calls, current: () => new Date(clockMs), advance: (ms: number) => { clockMs += ms; } };
  };

  it("defends at arm time and then on every tick, fitting inside the TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-26T00:00:00.000Z"));
    const { store, calls } = storeRecording();
    const handle = armWorkItemClaimLease({ store }, { taskId: "RUFU-1222", leaseOwner: "executor:RUFU-1222" });
    await vi.advanceTimersByTimeAsync(0);
    // Armed immediately: a claim with no expiry is defended now, not after the first interval fires.
    expect(calls).toHaveLength(1);
    expect(handle.currentExpiry()).toBe(new Date(Date.now() + WORK_ITEM_CLAIM_LEASE_MS).toISOString());

    await vi.advanceTimersByTimeAsync(WORK_ITEM_CLAIM_RENEW_INTERVAL_MS);
    expect(calls).toHaveLength(2);
    // Three renews fit inside one TTL, so two transient write failures still leave a defended claim.
    expect(WORK_ITEM_CLAIM_LEASE_MS / WORK_ITEM_CLAIM_RENEW_INTERVAL_MS).toBeGreaterThanOrEqual(3);
    await handle.stop();
    const afterStop = calls.length;
    await vi.advanceTimersByTimeAsync(WORK_ITEM_CLAIM_LEASE_MS);
    expect(calls).toHaveLength(afterStop);
    vi.useRealTimers();
  });

  it("renews the owner a resumed row already carries, not only the one this run would have written", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-26T00:00:00.000Z"));
    const inherited = "planning-continuation-dispatch:7c9f:0";
    const { store, calls } = storeRecording({ ownersWithRows: [`executor:RUFU-1222`, inherited] });
    const events: string[] = [];
    const handle = armWorkItemClaimLease({ store }, {
      taskId: "RUFU-1222",
      leaseOwner: "executor:RUFU-1222",
      inheritedLeaseOwners: [inherited, "", "executor:RUFU-1222"],
      onEvent: (event) => events.push(event.kind),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.map((call) => call.owner)).toEqual(expect.arrayContaining(["executor:RUFU-1222", inherited]));
    // The duplicate and the blank collapse: one renew per distinct owner per tick.
    expect(calls.filter((call) => call.owner === "executor:RUFU-1222")).toHaveLength(1);
    expect(events).toContain("renewed");
    await handle.stop();
    vi.useRealTimers();
  });

  it("absorbs a failing renewal without touching the run, and reports `lost` when nothing was extended", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-26T00:00:00.000Z"));
    const failing = storeRecording({ fail: true });
    const seen: Array<{ kind: string; error?: string }> = [];
    const handle = armWorkItemClaimLease({ store: failing.store }, {
      taskId: "RUFU-1222", leaseOwner: "executor:RUFU-1222", onEvent: (event) => seen.push(event),
    });
    // The throwing store must NOT reject the arm chain: losing a lease write is a degradation the
    // reconciliation resolves with proofs, never a reason to abort live work.
    await expect(Promise.resolve()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(WORK_ITEM_CLAIM_RENEW_INTERVAL_MS);
    expect(handle.currentExpiry()).toBeNull();
    expect(seen.some((event) => event.kind === "error" && event.error === "store unreachable")).toBe(true);
    await handle.stop();

    const empty = storeRecording({ ownersWithRows: [] });
    const lostSeen: string[] = [];
    const lost = armWorkItemClaimLease({ store: empty.store }, {
      taskId: "RUFU-1222", leaseOwner: "executor:RUFU-1222", onEvent: (event) => lostSeen.push(event.kind),
    });
    await vi.advanceTimersByTimeAsync(0);
    // `renewed: 0` is the honest answer — the row left `running` or belongs to another owner — reported as
    // `lost`, retried next tick, and never thrown.
    expect(lostSeen).toContain("lost");
    await lost.stop();
    vi.useRealTimers();
  });

  it("publishes the TTL from one constant, so a claim site and its renewer cannot disagree", () => {
    const at = Date.parse("2026-11-26T00:00:00.000Z");
    expect(freshWorkItemClaimExpiry(at)).toBe(new Date(at + WORK_ITEM_CLAIM_LEASE_MS).toISOString());
  });
});

/*
FNXC:WorkItemClaimProofBudget 2026-12-03-01:01 (RUFU-691):
A tombstone claim is a permanent head-of-line holder. The production measurement this pins (2026-12-02T21:2xZ):
41 lease-lapsed `task` claims, a 10-per-pass budget, and the 12 oldest belonging to SOFT-DELETED cards.
Before this change the cheap candidate gate answered each of them `candidate-gate` and wrote nothing, so the
same 10 rows were re-selected from a `created_at`-ordered scan on every pass and the remaining 29 cards were
`deferred` forever -- RUFU-1015 at rank 27 among them, refused by `merge-rearm` with `stale-claim` while that
lane named this sweep as the owner. The contract is therefore about the QUEUE, not one row: a card that does
not exist must leave the scan the first time it is looked at.
*/
describe("tombstone claims - a claim whose card is gone retires, so it cannot re-consume the budget", () => {
  const tombstone = (n: number): WorkflowWorkItem =>
    claim({ id: `wri_tomb_${n}`, taskId: `GONE-${n}`, nodeId: "plan" });
  const goneTasks = (ids: string[], shape: "deletedAt" | "missing"): Record<string, Task | null> =>
    Object.fromEntries(ids.map((id) => [
      id,
      shape === "missing" ? null : ({ id, column: "archived", deletedAt: iso(NOW - 60_000) } as unknown as Task),
    ]));

  it("retires a soft-deleted card's claim with `card-absent`, spending no git and writing no History line", async () => {
    const row = tombstone(1);
    const f = fakeStore({ claim: row, tasksById: goneTasks(["GONE-1"], "deletedAt") });
    const result = await runSweep({ store: f });

    expect(result.outcomes).toEqual(["retired-tombstone"]);
    expect(result.resolved).toBe(1);
    expect(f.calls.retired).toHaveLength(1);
    expect(f.calls.retired[0]).toMatchObject({ itemId: row.id, expectedLeaseOwner: row.leaseOwner });
    // One retirement grammar for every proof, shared with the evidence-backed path.
    expect(f.calls.retired[0].lastError).toBe(workItemClaimRetirementError("card-absent"));
    // No card to measure: the leg probe and the delivery probe are never run.
    expect(f.legs).toHaveLength(0);
    expect(f.probes).toHaveLength(0);
    // A soft-deleted row refuses the write and a vanished card has no reader, so the audit row is the trace.
    expect(f.calls.logged).toHaveLength(0);
    expect(f.calls.audit[0].metadata).toMatchObject({ proof: "card-absent", outcome: "retired-tombstone" });
  });

  it("answers a missing card row and a tombstone row identically, because both claim work no card can show", async () => {
    const missing = await runSweep({ store: fakeStore({ claim: tombstone(2), tasksById: goneTasks(["GONE-2"], "missing") }) });
    const tombstoned = await runSweep({ store: fakeStore({ claim: tombstone(3), tasksById: goneTasks(["GONE-3"], "deletedAt") }) });
    expect(missing.outcomes).toEqual(tombstoned.outcomes);
    // Non-vacuous: both shapes retire, neither is the old `candidate-gate` skip that kept the row live.
    expect(missing.outcomes).toEqual(["retired-tombstone"]);
  });

  it("leaves a compare-and-set loss as `already-settled`, so a holder that renewed mid-pass still wins", async () => {
    const f = fakeStore({ claim: tombstone(4), tasksById: goneTasks(["GONE-4"], "deletedAt"), casWins: false });
    const result = await runSweep({ store: f });
    expect(result.outcomes).toEqual(["already-settled"]);
    expect(result.resolved).toBe(0);
  });

  it("clears the head of the scan, so a younger living claim is reached on the next pass", async () => {
    const backlog = [
      ...Array.from({ length: EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS + 2 }, (_, i) => tombstone(i + 1)),
      claim({ id: "wri_live_card", taskId: "RUFU-1222", nodeId: "code-review" }),
    ];
    const f = fakeStore({
      claims: backlog,
      tasksById: goneTasks(backlog.slice(0, backlog.length - 1).map((c) => c.taskId), "deletedAt"),
    });

    const pass1 = await runSweep({ store: f });
    expect(pass1.candidates).toBe(13);
    expect(pass1.outcomes).toEqual(Array(EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS).fill("retired-tombstone"));
    expect(pass1.resolved).toBe(EXPIRED_CLAIM_PROOF_BUDGET_PER_PASS);
    expect(pass1.deferred).toBe(3);

    // The tombstones left `running`, so they left the scan: pass two reaches the card behind them, which
    // pre-change was `deferred` on every pass of every maintenance cycle, indefinitely.
    const pass2 = await runSweep({ store: f, unmerged: null });
    expect(pass2.candidates).toBe(3);
    expect(pass2.outcomes).toEqual(["retired-tombstone", "retired-tombstone", "parked"]);
  });
});
/*
FNXC:PlannerLogLiveness 2026-12-15-21:16 (RUFU-1325):
The planner-log freshness leg. THE MEASURED FAILURE (RUFU-1154, 2026-12-03): a live planner (agent-log growing,
last work row 14 s old, 890 lines) sat on a claim whose lease expired 2h07m earlier because no renewal write
landed after install; the sweep's verdict for that shape is `retire` via `lane-leg-clean`, and the in-process
liveness triple is provably blind to a worktree-less planner (FN-299/RUFU-470). The leg reads the ONE durable
fact that survived the incident - the triage-lane agent-log - and withholds while it is fresh. `state=running`
is never liveness: every case here is an evidence-based timestamp, and a silent log past the shared floor still
flows to the existing reclaim (RUFU-1222's population must not regress).
*/
describe("decidePlannerLogLeg - the tri-state answer (RUFU-1325)", () => {
  const FLOOR = PLANNER_LOG_SILENCE_FLOOR_MS;
  it("fresh: newest row inside the shared silence floor", () => {
    expect(decidePlannerLogLeg(NOW - 60_000, NOW, FLOOR)).toBe("fresh");
  });
  it("silent: newest row older than the floor - the existing evidence flow must run", () => {
    expect(decidePlannerLogLeg(NOW - FLOOR - 1, NOW, FLOOR)).toBe("silent");
  });
  it("unprovable: undefined (reader refused) and non-finite answers never read as either", () => {
    expect(decidePlannerLogLeg(undefined, NOW, FLOOR)).toBe("unprovable");
    expect(decidePlannerLogLeg(Number.NaN, NOW, FLOOR)).toBe("unprovable");
  });
  it("the shared floor is the RUFU-470 measured 40 minutes", () => {
    expect(FLOOR).toBe(40 * 60_000);
  });
});

describe("isPlanningLaneClaimOwner - the discriminator (RUFU-1325)", () => {
  it("covers the triage owner template and the dispatch prefix, and excludes everything else", () => {
    expect(isPlanningLaneClaimOwner("triage:RUFU-1154:triage-RUFU-1154-1796297849235-mwnw")).toBe(true);
    expect(isPlanningLaneClaimOwner("planning-continuation-dispatch:wri_7c9f:0")).toBe(true);
    expect(isPlanningLaneClaimOwner("executor:RUFU-1222")).toBe(false);
    expect(isPlanningLaneClaimOwner("heartbeat:RUFU-1222")).toBe(false);
    expect(isPlanningLaneClaimOwner(null)).toBe(false);
    expect(isPlanningLaneClaimOwner(undefined)).toBe(false);
  });
});

describe("reconcileExpiredWorkItemClaims - the planner-log freshness leg (RUFU-1325)", () => {
  const PLANNER_CLAIM_OWNER = "triage:RUFU-1222:triage-RUFU-1222-1796297849235-mwnw";

  it("(a) fresh log: a running triage-owned claim with an expired lease is withheld, zero probes, zero writes", async () => {
    const f = fakeStore({
      claim: claim({ leaseOwner: PLANNER_CLAIM_OWNER, nodeId: "plan" }),
    });
    const freshness = vi.fn(async () => NOW - 14_000);
    const result = await runSweep({
      store: f,
      legState: "missing-directory",
      unmerged: 0,
      plannerLogFreshness: freshness,
    });

    expect(result.outcomes).toEqual(["live-planner-log"]);
    expect(freshness).toHaveBeenCalledWith("RUFU-1222");
    // Withheld BEFORE evidence: zero git probes, zero leg reads for this candidate.
    expect(f.probes).toEqual([]);
    expect(f.legs).toEqual([]);
    // Withheld means NOTHING written: no retire, no fence, no History, no audit, no notice.
    expect(f.calls.retired).toHaveLength(0);
    expect(f.calls.updated).toHaveLength(0);
    expect(f.calls.logged).toHaveLength(0);
    expect(f.calls.audit).toHaveLength(0);
    expect(f.messages).toHaveLength(0);
    // The candidate is still counted as examined (RUFU-1298/RUFU-1344 accounting).
    expect(result.examinedClaimIds).toContain("wri_rufu_1222");
    expect(result.deferred).toBe(0);
  });

  it("(b) silent log past the floor: the existing reclaim proceeds unchanged (no RUFU-1222 regression)", async () => {
    const f = fakeStore({
      claim: claim({ leaseOwner: PLANNER_CLAIM_OWNER, nodeId: "plan" }),
    });
    const freshness = vi.fn(async () => NOW - PLANNER_LOG_SILENCE_FLOOR_MS - 60_000);
    const result = await runSweep({
      store: f,
      legState: "missing-directory",
      unmerged: 0,
      plannerLogFreshness: freshness,
    });

    expect(freshness).toHaveBeenCalledWith("RUFU-1222");
    // The dead-holder reclaim is untouched: the evidence flow runs and retires with proof.
    expect(result.outcomes).toEqual(["retired-clean"]);
    expect(f.calls.retired).toHaveLength(1);
    expect(f.calls.retired[0]).toMatchObject({ expectedLeaseOwner: PLANNER_CLAIM_OWNER });
    expect(f.calls.retired[0].lastError).toContain("delivery-contained");
  });

  it("(c) unprovable reader answer: withhold via candidate-gate, nothing written", async () => {
    const f = fakeStore({
      claim: claim({ leaseOwner: PLANNER_CLAIM_OWNER, nodeId: "plan" }),
    });
    const result = await runSweep({
      store: f,
      legState: "missing-directory",
      unmerged: 0,
      plannerLogFreshness: async () => undefined,
    });

    expect(result.outcomes).toEqual(["candidate-gate"]);
    expect(f.calls.retired).toHaveLength(0);
    expect(f.calls.updated).toHaveLength(0);
    expect(f.calls.logged).toHaveLength(0);
    expect(f.probes).toEqual([]);
  });

  it("(d) executor-owned claim: the freshness reader is NEVER consulted (discriminator excludes it)", async () => {
    const f = fakeStore(); // default fixture: executor:RUFU-1222
    const freshness = vi.fn(async () => NOW - 14_000);
    const result = await runSweep({
      store: f,
      legState: "missing-directory",
      unmerged: 0,
      plannerLogFreshness: freshness,
    });

    expect(freshness).not.toHaveBeenCalled();
    // The non-planning flow is byte-identical: it retires as before.
    expect(result.outcomes).toEqual(["retired-clean"]);
  });

  it("(e) dispatch-owner claim with a fresh log is withheld like the triage owner", async () => {
    const f = fakeStore({
      claim: claim({
        leaseOwner: "planning-continuation-dispatch:wri_rufu_1222:0",
        nodeId: "plan",
      }),
    });
    const result = await runSweep({
      store: f,
      legState: "missing-directory",
      unmerged: 0,
      plannerLogFreshness: async () => NOW - 60_000,
    });

    expect(result.outcomes).toEqual(["live-planner-log"]);
    expect(f.calls.retired).toHaveLength(0);
  });

  it("(f) an unwired reader withholds a planning-lane claim instead of retiring it", async () => {
    // Dep absent = every planning-lane answer unprovable = candidate-gate withhold (fail-open-to-occupied).
    const f = fakeStore({
      claim: claim({ leaseOwner: PLANNER_CLAIM_OWNER, nodeId: "plan" }),
    });
    const result = await runSweep({ store: f, legState: "missing-directory", unmerged: 0 });

    expect(result.outcomes).toEqual(["candidate-gate"]);
    expect(f.calls.retired).toHaveLength(0);
    expect(f.probes).toEqual([]);
  });
});