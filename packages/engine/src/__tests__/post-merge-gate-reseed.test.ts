/*
FNXC:UnrunPostMergeGateRecovery 2026-09-25-15:35 (RUFU-306):
A merge-confirmed card can sit in `in-review` forever because the enabled gate-mode post-merge group
never reported: the merge ran on the `merge-attempt` success edge, finalization refused, the run
ended, and nothing put the card back in front of the node. Measured on the production board
2026-09-25 as `Auto-merge finalization deferred for DGXS-313 / ROZV-290 … 'post-merge-verification'
has not reported`, with RUFU-220 and ROZV-286 parked the same way while their commits sat on `main`.

This lane must repair that WITHOUT three failure modes, and each has its own test below:
- it may not fabricate evidence — only a `missing` gate is seeded; an existing row carrying a real
  negative verdict is a review decision and re-running it would be a machine overruling a gate;
- it may not move the card — lifecycle containment (FN-207/FN-217) means the seeded continuation
  names the column the card actually stands in;
- it may not loop — finalize retries constantly, so the durable per-(task, gate) budget is what
  stops a gate that dies identically from burning model budget until the operator arrives.
*/
import { describe, expect, it, vi } from "vitest";
import {
  IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
  WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX,
  isWorkItemClaimProvenNonLive,
  type PostMergeProducerSurfaceObservation,
  type Task,
  type TaskStore,
} from "@fusion/core";

import {
  MAX_POST_MERGE_GATE_RESEED_ATTEMPTS,
  STALE_CONTINUATION_RECLAIM_LOG_MARKER,
  findStaleRunningGateContinuations,
  isTerminalPostMergeReseedRefusal,
  postMergeGateReseedLogMarker,
  resumeMissingPostMergeGate,
} from "../merge/post-merge-gate-reseed.js";
import { workItemClaimOccupancyWindows } from "../workflows/claim-liveness.js";
import { leaseAwareClaimOccupancy } from "./claim-occupancy-test-helpers.js";

const GATE_ID = "post-merge-verification";

const ir = {
  version: "v2",
  id: "builtin:coding",
  name: "Coding",
  nodes: [
    { id: "merge-attempt", kind: "action", column: "in-review" },
    {
      id: GATE_ID,
      kind: "optional-group",
      // The node's OWN column is the post-merge/complete lane — deliberately different from the
      // column the card stands in, so the in-place assertion below cannot pass by accident.
      column: "done",
      config: {
        phase: "post-merge",
        defaultOn: true,
        template: { nodes: [{ id: "post-merge-check", kind: "prompt", config: { gateMode: "gate" } }] },
      },
    },
  ],
  edges: [],
  columns: [
    { id: "in-review", label: "In review", traits: [] },
    { id: "done", label: "Done", traits: ["complete"] },
  ],
} as never;

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-306",
    column: "in-review",
    title: "Landed but unfinalized",
    description: "",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    enabledWorkflowSteps: [GATE_ID],
    workflowStepResults: [],
    /*
    FNXC:PostMergeRecovery 2026-10-01-09:01: the merged guard is upstream's `mergeConfirmed` (FN-9442) — the
    SHA alone used to be this seam's proof, but every caller proves landing before asking, so the fixture
    carries the durable confirmation the real row carries.

    FNXC:UnrunPostMergeGateRecovery 2026-10-07-12:34 (RUFU-306): the fixture deliberately carries NO
    `commitSha`. A squash-merge cleanup or an external-land reconciliation writes
    `{ mergeConfirmed: true, mergedAt }` with no sha at all, and that card is still merged — the class the
    guard must admit. A default that always supplied a sha would leave the no-sha proof class unexercised
    and a re-added `commitSha` condition green; the pair with the unconfirmed-sha case below is what pins
    the guard's key, so neither condition may be re-added.
    */
    mergeDetails: { mergeConfirmed: true },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  } as unknown as Task;
}

interface FakeOptions {
  seedResult?: { seeded: boolean; reason?: string };
  selectionReads?: boolean;
  /**
   * The DURABLE log, i.e. what `store.getTask` returns. Kept deliberately separate from the `task`
   * projection the caller hands the seam: the re-seed budget reads the former and a test that seeds
   * only the projection asserts the pre-RUFU-502 behavior.
   */
  durableLog?: Array<{ action: string }>;
  /**
   * Model the real append path: every marker the seam writes becomes visible to the NEXT durable read.
   * Without this, a growth test would have to hand-write each pass's log by hand.
   */
  accumulatesLog?: boolean;
  /** A hostile sink: the durable read itself fails, which must not read as "no attempts yet". */
  durableReadFails?: boolean;
}

function fakeStore(options: FakeOptions = {}) {
  const calls = {
    seed: [] as Array<Record<string, unknown>>,
    logged: [] as string[],
    audits: [] as Array<Record<string, unknown>>,
    selectionReads: 0,
  };
  const store = {
    getSettings: async () => ({}),
    getTaskWorkflowSelectionAsync: async () => null,
    /*
    FNXC:TestFixtureDuplicateKeys 2026-11-24-22:09 (RUFU-932):
    `getTaskWorkflowSelection` was declared twice in this literal: a dead `async () => null` stub above the
    counting version below. Object literals resolve duplicate keys last-one-wins, so the stub never answered a
    single read and `calls.selectionReads` has always counted the real reader. The dead stub is removed by
    RUFU-932, which added `scripts/check-no-duplicate-test-object-keys.mjs` to keep the class reddened.
    */
    getTaskWorkflowSelection: () => {
      if (options.selectionReads === false) return undefined;
      calls.selectionReads += 1;
      return { workflowId: "builtin:coding", stepIds: [] };
    },
    getWorkflowDefinition: async () => ({ ir }),
    listWorkflowWorkItemsForTask: async () => [],
    seedWorkspaceCodeReviewContinuationIfIdle: async (input: Record<string, unknown>) => {
      calls.seed.push(input);
      return options.seedResult ?? { seeded: true };
    },
    logEntry: async (_id: string, action: string) => { calls.logged.push(action); },
    recordRunAuditEvent: async (event: Record<string, unknown>) => { calls.audits.push(event); },
    /*
    FNXC:PostMergeReseedBudget 2026-10-03-07:12 (RUFU-502): the durable read, not the projection. The
    default `null` is the fake-store shape the counter treats as zero attempts; `accumulatesLog` makes
    the seam's own `logEntry` writes visible to the next read, the way production's append does.
    */
    getTask: async () => {
      if (options.durableReadFails) throw new Error("durable read unavailable");
      if (options.accumulatesLog) return { log: calls.logged.map((action) => ({ action })) };
      return options.durableLog ? { log: options.durableLog } : null;
    },
  };
  return { store: store as unknown as TaskStore, calls };
}

describe("resumeMissingPostMergeGate", () => {
  it("seeds the unreported gate in place, keeps the card's own column, and records one marker", async () => {
    const { store, calls } = fakeStore();

    const result = await resumeMissingPostMergeGate(store, task(), { source: "self-healing", contract: undefined });

    expect(result.outcome).toBe("seeded");
    expect(result.reason).toBe("seeded");
    expect(calls.seed).toHaveLength(1);
    const seed = calls.seed[0]!;
    expect(seed.nodeId).toBe(GATE_ID);
    expect(seed.state).toBe("runnable");
    // Lifecycle containment: the seed must name where the card actually stands, never a lane it is
    // being pushed back into.
    expect(seed.sourceColumn).toBe("in-review");
    expect(seed.targetColumn).toBe("in-review");
    expect(seed.targetColumn).not.toBe(ir.nodes[1].column);
    expect(calls.logged.filter((line) => line.startsWith(postMergeGateReseedLogMarker(GATE_ID)))).toHaveLength(1);
    expect(calls.audits.some((event) => event.mutationType === "task:merge-unrun-post-merge-gate-reseeded")).toBe(true);
  });

  it("refuses to re-run a gate that produced a real negative verdict", async () => {
    const { store, calls } = fakeStore();
    const decided = task({
      workflowStepResults: [{ workflowStepId: GATE_ID, status: "failed", verdict: "REVISE" }],
    } as never);

    const result = await resumeMissingPostMergeGate(store, decided, { source: "self-healing", contract: undefined });

    expect(result.outcome).toBe("not-seeded");
    expect(result.reason).toBe("gate-not-resumable");
    expect(calls.seed).toHaveLength(0);
    expect(calls.logged).toHaveLength(0);
  });

  /*
  FNXC:PostMergeReseedBudget 2026-10-03-07:12 (RUFU-502): the markers live in the DURABLE log. Before the
  fix this test passed markers through the `task` projection, which is exactly the shape production hands
  this lane (`listTasks({ slim: true })` answers `log: []`), so it was pinning the dead arm.
  */
  it("stops after the durable per-gate budget, because finalize retries forever", async () => {
    const marker = postMergeGateReseedLogMarker(GATE_ID);
    const spent = task();
    const { store, calls } = fakeStore({
      durableLog: Array.from({ length: MAX_POST_MERGE_GATE_RESEED_ATTEMPTS }, (_, index) => ({
        action: `${marker} attempt ${index}`,
      })),
    });

    const result = await resumeMissingPostMergeGate(store, spent, { source: "self-healing", contract: undefined });

    expect(result.reason).toBe("rerun-budget-exhausted");
    expect(result.priorAttemptCount).toBe(MAX_POST_MERGE_GATE_RESEED_ATTEMPTS);
    expect(calls.seed).toHaveLength(0);
  });

  /*
  FNXC:PostMergeReseedBudget 2026-10-03-07:12 (RUFU-502), Requirement 3:
  The card stands where a board read hands `log: []` while the durable log accumulates every marker the
  seam writes. The assertion is the GROWING counter, not an early refusal: with a ceiling of 3 the first
  three passes run (from durable states 0, 1, 2) and only the fourth is refused. Pre-fix every pass read
  zero, so all four seeded and each marker claimed `reseed 1 of 3`.
  */
  it("counts its own markers across passes when the board read hands an empty projection", async () => {
    const { store, calls } = fakeStore({ accumulatesLog: true });
    const slimCard = task({ log: [] } as never);

    const passes: Array<number | undefined> = [];
    for (let pass = 0; pass < MAX_POST_MERGE_GATE_RESEED_ATTEMPTS + 1; pass += 1) {
      const result = await resumeMissingPostMergeGate(store, slimCard, { source: "self-healing", contract: undefined });
      passes.push(result.priorAttemptCount);
      if (result.outcome !== "seeded") expect(result.reason).toBe("rerun-budget-exhausted");
    }

    expect(passes).toEqual([0, 1, 2, 3]);
    // Three seeds, then the fourth pass is refused: the ceiling is enforced, and enforced late enough
    // that a single flaky gate still gets its three real runs.
    expect(calls.seed).toHaveLength(MAX_POST_MERGE_GATE_RESEED_ATTEMPTS);
    // Requirement 2: the marker names the attempt it actually is, so the durable log cannot lie.
    expect(calls.logged.map((line) => line.match(/reseed (\d+) of (\d+)/)?.[0]))
      .toEqual(["reseed 1 of 3", "reseed 2 of 3", "reseed 3 of 3"]);
  });

  it("does not let another gate's durable markers spend this gate's budget", async () => {
    const otherGate = "post-merge-other-check";
    const { store, calls } = fakeStore({
      durableLog: [
        { action: `${postMergeGateReseedLogMarker(otherGate)}; (reseed 1 of 3)` },
        { action: `[post-merge-gate-reseed] gate '${otherGate}'` },
        { action: `[post-merge-gate-reseed] gate '${otherGate}' attempt 2` },
      ],
    });

    const result = await resumeMissingPostMergeGate(store, task(), { source: "self-healing", contract: undefined });

    expect(result.outcome).toBe("seeded");
    expect(result.priorAttemptCount).toBe(0);
    expect(calls.seed).toHaveLength(1);
  });

  /*
  FNXC:PostMergeReseedBudget 2026-10-03-08:13 (RUFU-502 review, finding F2):
  An unreadable durable row must not read as a fresh budget AND must not throw past the caller's batch
  loop: the seam answers with the named refusal, seeds nothing, and lets the next card in the pass run.
  It is deliberately NOT terminal — a later pass can read the row fine.
  */
  it("names an unreadable durable read instead of reading a fresh budget or cancelling the pass", async () => {
    const { store, calls } = fakeStore({ durableReadFails: true });

    const result = await resumeMissingPostMergeGate(store, task(), { source: "self-healing", contract: undefined });

    expect(result.outcome).toBe("not-seeded");
    expect(result.reason).toBe("durable-read-unavailable");
    expect(isTerminalPostMergeReseedRefusal(result.reason)).toBe(false);
    expect(calls.seed).toHaveLength(0);
    expect(calls.logged).toHaveLength(0);
  });

  it("treats every operator hold as absolute, and admits only the stall park it is undoing", async () => {
    const held = [
      task({ userPaused: true } as never),
      task({ paused: true, pausedReason: "operator-hold" } as never),
    ];
    for (const card of held) {
      const { store, calls } = fakeStore();
      const result = await resumeMissingPostMergeGate(store, card, { source: "self-healing", contract: undefined });
      expect(result.reason).toBe("operator-held");
      expect(calls.seed).toHaveLength(0);
    }

    /*
    FNXC:PostMergeCloseout 2026-10-13-07:51 (merge origin/main):
    Both halves of the auto-merge decision are pinned here, because the two signals are different kinds of
    thing. PROJECT auto-merge Off still holds the whole lane (FN-5147: `in-review` is human-terminal), so the
    seam must refuse it. A per-card `autoMerge: false` no longer does — that value is often inherited or
    engine-authored (FN-6444) and the card reaching this seam has a durable landing already proven, so what
    remains is closeout, not a landing decision. The per-card case used to sit in the absolute-holds list
    above; asserting it as admitted is what keeps the removal from silently unpinning either side.
    */
    const projectOff = fakeStore();
    (projectOff.store as unknown as { getSettings: () => Promise<Record<string, unknown>> }).getSettings
      = async () => ({ autoMerge: false });
    /*
    FNXC:PostMergeReseedRefusalNaming 2026-11-04-00:54 (RUFU-873):
    This assertion used to read `.toBe("engine-paused")` for a board whose only condition was auto-merge Off,
    which is what an operator then had to chase: the audit row named a pause that did not exist. The arm is now
    pinned to the condition that withheld it, and the other two withholdings in the same compound are pinned
    beside it so the three cannot collapse back into one label. Withholding itself is unchanged: every case
    below still seeds nothing.
    */
    expect((await resumeMissingPostMergeGate(projectOff.store, task(), { source: "self-healing", contract: undefined })).reason)
      .toBe("auto-merge-off");
    expect(projectOff.calls.seed).toHaveLength(0);

    const enginePaused = fakeStore();
    (enginePaused.store as unknown as { getSettings: () => Promise<Record<string, unknown>> }).getSettings
      = async () => ({ enginePaused: true });
    expect((await resumeMissingPostMergeGate(enginePaused.store, task(), { source: "self-healing", contract: undefined })).reason)
      .toBe("engine-paused");
    expect(enginePaused.calls.seed).toHaveLength(0);

    const manualPr = fakeStore();
    const manualPrTask = task({ prInfo: { number: 1, status: "open", manual: true } as never } as never);
    expect((await resumeMissingPostMergeGate(manualPr.store, manualPrTask, { source: "self-healing", contract: undefined })).reason)
      .toBe("manual-pr-open");
    expect(manualPr.calls.seed).toHaveLength(0);

    /* None of these may be terminal: each names a condition that clears on a later pass (setting flipped back,
    pause lifted, PR closed), so the card keeps transient-defer instead of being handed to an operator. */
    expect(["auto-merge-off", "manual-pr-open", "engine-paused"]
      .map((r) => isTerminalPostMergeReseedRefusal(r as never)))
      .toEqual([false, false, false]);

    const perCardFalse = fakeStore();
    expect((await resumeMissingPostMergeGate(perCardFalse.store, task({ autoMerge: false } as never), { source: "self-healing", contract: undefined })).outcome)
      .not.toBe("operator-held");

    const parkedByOurOwnLane = task({ paused: true, pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON } as never);
    const admitted = fakeStore();
    expect((await resumeMissingPostMergeGate(admitted.store, parkedByOurOwnLane, { source: "self-healing", contract: undefined })).outcome).toBe("seeded");
  });

  /*
  FNXC:UnrunPostMergeGateRecovery 2026-10-07-12:34 (RUFU-306):
  Proof-class regression lock. The refusal this lane exists to stop was silent, and the shape that made it
  silent was a card that was genuinely merged but held no local `commitSha`. These two cases pin both sides
  of the guard's key: the confirmation admits, the SHA alone does not, and a refusal that cannot seed may
  not even begin workflow resolution.
  */
  it("seeds from a merge confirmation that carries no commitSha, because a landed card need not", async () => {
    const noSha = task({ mergeDetails: { mergeConfirmed: true, mergedAt: new Date().toISOString() } as never });
    expect(noSha.mergeDetails?.commitSha).toBeUndefined();
    const { store, calls } = fakeStore();

    const result = await resumeMissingPostMergeGate(store, noSha, { source: "manual-reconcile", contract: undefined });

    expect(result.outcome).toBe("seeded");
    expect(calls.seed).toHaveLength(1);
    expect(calls.seed[0]).toMatchObject({ nodeId: GATE_ID, targetColumn: "in-review" });
  });

  it("refuses a bare commitSha that carries no merge confirmation, without touching the graph", async () => {
    const unconfirmed = task({
      mergeDetails: { commitSha: "c1321d86936e6187ff8b5c769d2c15e204c4a3cb" } as never,
    });
    const { store, calls } = fakeStore();

    const result = await resumeMissingPostMergeGate(store, unconfirmed, { source: "manual-reconcile", contract: undefined });

    expect(result.reason).toBe("no-merge-proof");
    expect(calls.seed).toHaveLength(0);
    expect(calls.logged).toHaveLength(0);
    // An unconfirmed sha must not even start workflow resolution — the guard runs first.
    expect(calls.selectionReads).toBe(0);
  });

  it("demands landed proof before touching the graph, and stays silent without a selection read", async () => {
    const withoutProof = fakeStore();
    expect((await resumeMissingPostMergeGate(withoutProof.store, task({ mergeDetails: {} } as never), { source: "self-healing", contract: undefined })).reason)
      .toBe("no-merge-proof");
    // An empty mergeDetails object must not even start workflow resolution.
    expect(withoutProof.calls.selectionReads).toBe(0);

    const blind = fakeStore({ selectionReads: false });
    const blindStore = Object.assign(blind.store, { getTaskWorkflowSelection: undefined }) as unknown as TaskStore;
    expect((await resumeMissingPostMergeGate(blindStore, task(), { source: "self-healing", contract: undefined })).reason).toBe("gate-not-resumable");
  });

  it("reports an idle-seed refusal as a refusal and logs no budget marker", async () => {
    const { store, calls } = fakeStore({ seedResult: { seeded: false, reason: "active-continuation" } });

    const result = await resumeMissingPostMergeGate(store, task(), { source: "self-healing", contract: undefined });

    expect(result.outcome).toBe("not-seeded");
    expect(result.reason).toBe("active-continuation");
    expect(calls.logged).toHaveLength(0);
    expect(calls.audits).toHaveLength(0);
  });
});

/*
FNXC:PostMergeRecovery 2026-10-09-15:20 (RUFU-610):
The safety of the reclaim lives entirely in this predicate, because the write it enables (retire + seed) is not
self-limiting. Measured production shape: `leaseOwner = planning-continuation-dispatch:<id>:0`,
`lease_expires_at IS NULL`, `updated_at` 6,6-10,7 h old, exactly one such row per stuck card.
*/
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const zombieRow = (overrides: Record<string, unknown> = {}) => ({
  id: "wi-zombie",
  kind: "task",
  nodeId: GATE_ID,
  state: "running",
  leaseExpiresAt: null,
  updatedAt: hoursAgo(7),
  ...overrides,
});

describe("findStaleRunningGateContinuations", () => {
  it("reclaims this gate's own leaseless running row once it is past the floor", () => {
    expect(findStaleRunningGateContinuations([zombieRow()] as never, GATE_ID).map((i) => i.id)).toEqual(["wi-zombie"]);
  });

  it("reclaims a row whose lease already expired, because an expired lease proves no owner", () => {
    expect(findStaleRunningGateContinuations([zombieRow({ leaseExpiresAt: hoursAgo(3) })] as never, GATE_ID)).toHaveLength(1);
  });

  it("leaves a row that still holds a live lease", () => {
    const items = [zombieRow({ leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() })];
    expect(findStaleRunningGateContinuations(items as never, GATE_ID)).toEqual([]);
  });

  it("leaves a row younger than the floor, which is ordinary in-flight work", () => {
    expect(findStaleRunningGateContinuations([zombieRow({ updatedAt: hoursAgo(0.5) })] as never, GATE_ID)).toEqual([]);
  });

  it("leaves a row whose write timestamp is unreadable, because an unprovable age is not proof of death", () => {
    expect(findStaleRunningGateContinuations([zombieRow({ updatedAt: null })] as never, GATE_ID)).toEqual([]);
  });

  it("refuses the pass when any active row belongs to a different node", () => {
    // Retiring a reviewer that is live on another node is not this lane's decision to make.
    const items = [zombieRow(), zombieRow({ id: "wi-review", nodeId: "code-review" })];
    expect(findStaleRunningGateContinuations(items as never, GATE_ID)).toEqual([]);
  });

  it.each(["held", "retrying", "runnable"] as const)(
    "refuses a %s row: only an ownerless running row is dead work", (state) => {
      expect(findStaleRunningGateContinuations([zombieRow({ state })] as never, GATE_ID)).toEqual([]);
    },
  );

  it("says nothing when the card holds no active continuation", () => {
    expect(findStaleRunningGateContinuations([zombieRow({ state: "succeeded" })] as never, GATE_ID)).toEqual([]);
  });
});

describe("resumeMissingPostMergeGate stale continuation reclaim", () => {
  it("retires the gate's own ownerless running row and seeds, instead of refusing not-idle", async () => {
    const { store, calls } = fakeStore();
    const transitions: Array<{ id: string; state: string; patch: Record<string, unknown> }> = [];
    Object.assign(store, {
      listWorkflowWorkItemsForTask: async () => [zombieRow()],
      transitionWorkflowWorkItem: async (id: string, state: string, patch: Record<string, unknown> = {}) => {
        transitions.push({ id, state, patch });
        return { id, state };
      },
    });

    const result = await resumeMissingPostMergeGate(store, task(), { source: "manual-reconcile", contract: undefined });

    expect(result.outcome).toBe("seeded");
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatchObject({
      id: "wi-zombie",
      state: "failed",
      patch: { lastError: "stale-running-continuation-reclaimed", leaseOwner: null, leaseExpiresAt: null },
    });
    expect(calls.seed).toHaveLength(1);
    expect(calls.logged.some((line) => line.includes("retired 1 abandoned running continuation"))).toBe(true);
    // A reclaim is not an attempt: only the seam's own counted marker may charge the budget.
    expect(calls.logged.filter((line) => line.startsWith(postMergeGateReseedLogMarker(GATE_ID)))).toHaveLength(1);
    expect(STALE_CONTINUATION_RECLAIM_LOG_MARKER).not.toBe(postMergeGateReseedLogMarker(GATE_ID));
  });

  it("does not retire another node's running row, and still reports the idle-seed refusal", async () => {
    const { store } = fakeStore({ seedResult: { seeded: false, reason: "active-continuation" } });
    const transitions: string[] = [];
    Object.assign(store, {
      listWorkflowWorkItemsForTask: async () => [zombieRow({ id: "wi-review", nodeId: "code-review" })],
      transitionWorkflowWorkItem: async (id: string) => { transitions.push(id); return { id }; },
    });

    const result = await resumeMissingPostMergeGate(store, task(), { source: "manual-reconcile", contract: undefined });

    expect(result.reason).toBe("active-continuation");
    expect(transitions).toEqual([]);
  });
});

/*
FNXC:PostMergeRecovery 2026-12-02-01:35 (RUFU-465 Branch A pin):
The original wedge was reported on 2026-10-01 as a landed card refused every reseed because its OWN
still-`running` `merge`-node continuation answered the idle check as an active occupant. Two authorities
shipped after that measurement, and Step 0 measured which one actually owns the shape:
  - RUFU-610's `findStaleRunningGateContinuations` does NOT. Its guard requires EVERY active task row to
    sit on the gate's own node, so an off-gate occupant makes it answer `[]` on purpose (pinned above by
    "refuses the pass when any active row belongs to a different node", which this change leaves alone).
  - RUFU-1222 clause 6 DOES. The seam already hands the idle seed `{ claimLiveness: workItemClaimOccupancyWindows() }`,
    and the seed's idle check partitions `kind:'task'` rows through `isWorkItemClaimProvenNonLive` — a
    `running` row whose lease nobody is defending, judged at a 90-minute own-clock floor, is excluded from
    the block list and retired to `failed` inside the seed's own transaction and advisory lock. That floor
    is STRICTER than RUFU-610's two hours, so it clears the reported row.
So no new mechanism was authored: a `retirePredecessorId` option over this path would duplicate shipped
machinery. What was missing was any TEST — the off-gate post-merge shape had none, and the fake seed stub
above hands back a canned answer, so it could not show which rows the real primitive refuses on. The stub
below therefore delegates the decision to the shipped predicate, which is what makes these cases non-vacuous:
widen the exclusion and they go red, narrow it and the symptom case goes red.

The residual refusals are as much of this pin as the seeded case. Each names a claim that could still be
defending itself, and a fix that swallowed them would be the "widen the idle check to ignore running"
failure mode the original description forbids.
*/
const CLAIM_FLOOR_AGO = new Date(
  Date.now() - 150 * 60_000,
).toISOString();

function offGateContinuation(overrides: Record<string, unknown> = {}) {
  return {
    id: "wi-merge-running",
    kind: "task",
    // Deliberately NOT the gate's node: this is the run's own merge continuation, the row the wedge named.
    nodeId: "merge-attempt",
    state: "running",
    leaseOwner: "merge-dispatch",
    leaseExpiresAt: null,
    runId: "RUFU-306:builtin:coding:merge",
    updatedAt: CLAIM_FLOOR_AGO,
    createdAt: CLAIM_FLOOR_AGO,
    ...overrides,
  };
}

/**
 * A seed stub that decides like the shipped core primitive instead of like a fixture.
 *
 * `seedWorkspaceCodeReviewContinuationIfIdle` is PostgreSQL-only (a real unique index defines "one active
 * continuation"), so its own acceptance lives in the pg lane. What is provable here is the seam's half:
 * that it asks the lease question, and that it maps each partition the predicate produces onto the one
 * outcome word it owns. The decision itself is the shipped `isWorkItemClaimProvenNonLive`, imported and
 * never restated, and the windows are the ones the seam passed in, so a dropped second argument makes
 * every row occupy and the symptom case fails instead of quietly passing.
 */
function clauseSixSeedStub(
  rows: Array<Record<string, unknown>>,
  recorded: {
    seedArgs: Array<[Record<string, unknown>, unknown]>;
    retired: Array<{ id: string; state: string; patch: Record<string, unknown> }>;
  },
) {
  return async (input: Record<string, unknown>, options?: unknown) => {
    recorded.seedArgs.push([input, options]);
    const windows = (options as { claimLiveness?: Parameters<typeof isWorkItemClaimProvenNonLive>[1] }).claimLiveness;
    const unclaimed = rows.filter((row) => row.kind === "task"
      && isWorkItemClaimProvenNonLive(row as never, windows));
    // The shipped order, mirrored: a blocking row returns BEFORE any retirement, so a refused seed mutates
    // nothing. Getting this ordering wrong is what would let a refusal retire a row it never wrote.
    if (rows.length - unclaimed.length > 0) return { seeded: false as const, reason: "active-continuation" as const };
    for (const row of unclaimed) {
      recorded.retired.push({
        id: row.id as string,
        state: "failed",
        patch: {
          leaseOwner: null,
          leaseExpiresAt: null,
          lastError: `${WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX}seed-workspace-review-continuation`,
        },
      });
    }
    return { seeded: true as const, workItemId: "wi-successor", retiredUnclaimedCount: unclaimed.length };
  };
}

describe("resumeMissingPostMergeGate against clause 6's claim read (RUFU-465)", () => {
  function harness(rows: Array<Record<string, unknown>>) {
    const { store, calls } = fakeStore();
    const recorded = {
      seedArgs: [] as Array<[Record<string, unknown>, unknown]>,
      retired: [] as Array<{ id: string; state: string; patch: Record<string, unknown> }>,
      reclaimed: [] as string[],
    };
    Object.assign(store, {
      listWorkflowWorkItemsForTask: async () => rows,
      transitionWorkflowWorkItem: async (id: string) => { recorded.reclaimed.push(id); return { id }; },
      seedWorkspaceCodeReviewContinuationIfIdle: clauseSixSeedStub(rows, recorded),
    });
    return { store, calls, recorded };
  }

  it("seeds past the run's own dead merge continuation and retires exactly that row", async () => {
    const { store, calls, recorded } = harness([offGateContinuation()]);

    const result = await resumeMissingPostMergeGate(store, task(), { source: "self-healing", contract: undefined });

    expect(result).toMatchObject({ outcome: "seeded", reason: "seeded", workflowStepId: GATE_ID });
    // The dead predecessor is terminal, so the unique active-continuation index is free for the successor.
    expect(recorded.retired).toHaveLength(1);
    expect(recorded.retired[0]).toMatchObject({ id: "wi-merge-running", state: "failed" });
    // The retired row carries the CLAIM-READ exclusion token and not the reconciler's verdict token: an
    // excluded claim is permission to stop waiting, never a delivery proof.
    expect(recorded.retired[0]!.patch.lastError).toMatch(new RegExp(`^${WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX}`));
    expect(recorded.retired[0]!.patch.lastError).not.toMatch(/^claim-reconciled:/);
    // The lease question was asked with the engine-owned windows, never a lease-blind read.
    expect(recorded.seedArgs).toHaveLength(1);
    expect(recorded.seedArgs[0]![1]).toEqual(leaseAwareClaimOccupancy);
    // The successor names the gate and the column the card stands in.
    expect(recorded.seedArgs[0]![0]).toMatchObject({ nodeId: GATE_ID, kind: "task", state: "runnable", sourceColumn: "in-review", targetColumn: "in-review" });
    // One marker, and no reclaim line: RUFU-610's authority never owns an off-gate row.
    expect(calls.logged.filter((line) => line.startsWith(postMergeGateReseedLogMarker(GATE_ID)))).toHaveLength(1);
    expect(calls.logged.some((line) => line.includes(STALE_CONTINUATION_RECLAIM_LOG_MARKER))).toBe(false);
    expect(recorded.reclaimed).toEqual([]);
  });

  it("charges no reseed attempt for a retirement, because a retirement is not a dispatch", async () => {
    const { store, calls, recorded } = harness([offGateContinuation()]);

    const result = await resumeMissingPostMergeGate(store, task(), { source: "auto-merge", contract: undefined });

    expect(result.priorAttemptCount).toBe(0);
    expect(recorded.retired).toHaveLength(1);
    // The budget counts only this seam's own counted markers and its own unreported dispatches; the retired
    // row carries neither, so a second pass still sees a debt of one, not of two.
    expect(calls.logged.filter((line) => line.startsWith(postMergeGateReseedLogMarker(GATE_ID)))).toHaveLength(1);
    const audit = calls.audits.find((event) => event.mutationType === "task:merge-unrun-post-merge-gate-reseeded");
    expect(audit?.metadata).toMatchObject({ attempt: 1, maxAttempts: MAX_POST_MERGE_GATE_RESEED_ATTEMPTS, outcome: "seeded" });
  });

  it.each([
    ["a running row still inside the floor", () => offGateContinuation({ updatedAt: new Date(Date.now() - 60_000).toISOString() })],
    ["a row whose lease is still live", () => offGateContinuation({ leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() })],
    ["a held row, which clause 6 never judges", () => offGateContinuation({ state: "held" })],
    ["a retrying row, which clause 6 never judges", () => offGateContinuation({ state: "retrying" })],
    ["a non-task kind, which clause 6 never proves dead", () => offGateContinuation({ kind: "workflow-step" })],
  ] as Array<[string, () => Record<string, unknown>]>)(
    "still refuses for %s and replaces nothing", async (_label, makeRow) => {
      const { store, calls, recorded } = harness([makeRow()]);

      const result = await resumeMissingPostMergeGate(store, task(), { source: "self-healing", contract: undefined });

      expect(result).toMatchObject({ outcome: "not-seeded", reason: "active-continuation" });
      expect(recorded.retired).toEqual([]);
      expect(recorded.reclaimed).toEqual([]);
      expect(calls.logged).toHaveLength(0);
      expect(calls.audits).toHaveLength(0);
    },
  );

  it("refuses a mixed population without retiring anything, keeping the live on-gate reviewer", async () => {
    // RUFU-610 refuses a mixed population on purpose. Clause 6 classifies the off-gate row as unclaimed, but
    // the seed retires ONLY on the arm it is about to write: a withheld seed must mutate nothing, so the
    // dead row survives this pass and the live reviewer is untouched. Retirement is never a side effect of a
    // refusal — that ordering is the same one `retirePredecessorId` was moved to for planning.
    const { store, recorded } = harness([
      offGateContinuation({ id: "wi-gate-live", nodeId: GATE_ID, leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() }),
      offGateContinuation(),
    ]);

    const result = await resumeMissingPostMergeGate(store, task(), { source: "self-healing", contract: undefined });

    expect(result.reason).toBe("active-continuation");
    expect(recorded.retired).toEqual([]);
    expect(recorded.reclaimed).toEqual([]);
  });

  it("asks the lease question with the windows the engine owns, never a copy", async () => {
    const { store, recorded } = harness([]);

    await resumeMissingPostMergeGate(store, task(), { source: "self-healing", contract: undefined });

    const windows = (recorded.seedArgs[0]![1] as { claimLiveness: ReturnType<typeof workItemClaimOccupancyWindows> }).claimLiveness;
    expect(windows.unattributedFloorMs).toBe(workItemClaimOccupancyWindows().unattributedFloorMs);
    expect(windows.lapseGraceMs).toBe(workItemClaimOccupancyWindows().lapseGraceMs);
    expect(Number.isFinite(Date.parse(windows.now))).toBe(true);
  });
});

/*
FNXC:PostMergeRecovery 2026-12-02-02:05 (RUFU-465 Step 3):
A successful seed is only recovered work if every surface that waits on it can SAY so. The reporting word
for a post-merge seed is `resumed`, and it is produced in exactly one place
(`reconcileLandedReviewTask` maps this seam's `outcome:"seeded"` onto it); the CLI and the dashboard each
read that word off the result. What was untested was the whole reporting chain from this seam outward: the
seam's own result had coverage, the reconcile arm had coverage, and nothing connected them, so a rename on
either side of that single mapping would have made `fn task reconcile` report a real recovery as a refusal
while the engine kept working. Each of the four surfaces the description names is pinned below — CLI
reconciliation and the manual merge lane both enter through `manual-reconcile`, which is why that one source
carries two cases.

The guard rails matter as much as the happy word: a deferral must stay a deferral (the not-idle refusal
names a live lease and spends nothing), and a successful seed must not ALSO look terminal — no column move,
no hand-off, no blocked park, because a card whose gate has just been re-seeded is waiting for work, not
waiting for an operator.
*/
describe("resumeMissingPostMergeGate reports one word to every surface that waits on it (RUFU-465)", () => {
  function reportingHarness(rows: Array<Record<string, unknown>> = []) {
    const { store, calls } = fakeStore();
    const handoff = vi.fn(async () => {
      throw new Error("a successful post-merge seed must not hand the card off to review");
    });
    const moveTask = vi.fn(async () => {
      throw new Error("a successful post-merge seed must not move the card");
    });
    Object.assign(store, {
      listWorkflowWorkItemsForTask: async () => rows,
      handoffTaskToReview: handoff,
      moveTask,
    });
    return { store, calls, handoff, moveTask };
  }

  it.each([["self-healing"], ["auto-merge"], ["manual-reconcile"]])(
    "reports `seeded` for the %s surface, and only that",
    async (source) => {
      const { store, calls, handoff, moveTask } = reportingHarness();

      const result = await resumeMissingPostMergeGate(store, task(), { source, contract: undefined });

      expect(result.outcome).toBe("seeded");
      // `seeded` is the seam's word; `resumed` is the word the surfaces build on. Nothing else is emitted.
      expect(calls.audits.map((event) => event.mutationType)).toEqual([
        "task:merge-unrun-post-merge-gate-reseeded",
      ]);
      expect(calls.audits[0]!.metadata).toMatchObject({ outcome: "seeded" });
      // No false terminal handoff after a successful seed.
      expect(handoff).not.toHaveBeenCalled();
      expect(moveTask).not.toHaveBeenCalled();
      expect(calls.logged.some((line) => /blocked|terminal|exhausted/i.test(line))).toBe(false);
    },
  );

  it("keeps an active-lease deferral a deferral: non-terminal, unaudited, and the one refusal a surface must word as 'not idle'", async () => {
    const { store, calls } = fakeStore();
    Object.assign(store, {
      seedWorkspaceCodeReviewContinuationIfIdle: async () => ({ seeded: false as const, reason: "active-continuation" as const }),
    });

    const result = await resumeMissingPostMergeGate(store, task(), { source: "manual-reconcile", contract: undefined });

    expect(result).toMatchObject({ outcome: "not-seeded", reason: "active-continuation" });
    // A live lease is not a spent budget; the reconcile arm words it as upstream's not-idle sentence, and
    // a pass that seeded nothing records no reseed audit.
    expect(isTerminalPostMergeReseedRefusal(result.reason)).toBe(false);
    expect(calls.audits).toHaveLength(0);
    expect(calls.logged).toHaveLength(0);
  });
});

/*
FNXC:PostMergeProducerSurface 2026-11-02-20:25 (RUFU-450):
This seam and the finalizer used to answer "is this gate owed?" from two independent readings, which is how a
landed card got `has not reported` from one lane and `gate-not-resumable` from the other while both were
"correct". The seam now consumes the caller's already-resolved observation in its own core reads, so the
exemption is ONE fact every surface reads — and it still never produces that observation or consults its own
refusal taxonomy to decide dispatchability. The paired cases below are the non-vacuous form of that claim:
the observation is the only difference between the two fixtures, so a threading regression (an argument
dropped on the way to `getPostMergeEvidenceGateStatuses`) turns the first case red, and an over-broad
exemption (resolving a live hop away) turns the second red.
*/
describe("resumeMissingPostMergeGate under the producer-surface observation", () => {
  it("refuses to seed a gate whose requirement the observation resolved, and spends no budget doing it", async () => {
    const { store, calls } = fakeStore();
    const producerGone: PostMergeProducerSurfaceObservation = {
      surface: "ref-absent", mergeConfirmed: true, producerCanRun: false,
    };

    const result = await resumeMissingPostMergeGate(store, task(), {
      source: "self-healing", contract: undefined, producerSurface: producerGone,
    });

    expect(result).toMatchObject({ outcome: "not-seeded", reason: "gate-not-resumable" });
    expect(calls.seed).toHaveLength(0);
    // Nothing was owed, so nothing may be charged: a refused-but-not-needed seed would spend the card's
    // durable per-gate budget for a gate that will never run.
    expect(calls.logged.filter((line) => line.startsWith(postMergeGateReseedLogMarker(GATE_ID)))).toHaveLength(0);
  });

  it("keeps seeding the identical card when the observation says a producer can still run", async () => {
    const { store, calls } = fakeStore();
    const producerLive: PostMergeProducerSurfaceObservation = {
      surface: "ref-absent", mergeConfirmed: true, producerCanRun: true,
    };

    const result = await resumeMissingPostMergeGate(store, task(), {
      source: "self-healing", contract: undefined, producerSurface: producerLive,
    });

    expect(result.outcome).toBe("seeded");
    expect(calls.seed).toHaveLength(1);
  });
});
