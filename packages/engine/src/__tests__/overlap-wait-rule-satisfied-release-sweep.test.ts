/*
FNXC:OverlapWaitAttribution 2026-12-02-04:20 (RUFU-1133 — a withheld overlap wait names its conjunct):

The class this card is named for has two halves. The release half is pinned in
`packages/core/src/__tests__/postgres/overlap-wait-rule-satisfied-marker-release.pg.test.ts`: a wait whose holder
is `done`, checkout-free and delivered releases its marker and its queue gate in ONE healing pass. The other half
is what the reporter actually read off the board while that pass was not running: the same sentence, repeated,
about a wait that was already spent —

  "File-scope overlap wait is still unsatisfied — in-place retry budget exhausted; the card stays held …"

— carrying no conjunct, on 107 cards whose named predecessor satisfies the release rule. A refusal that cannot
name which conjunct is unmet is not a diagnosis, and a refusal written when NO conjunct is unmet is a false
claim about the card's own state. Both are fixed here, and this file pins the difference in both directions:

  * rule satisfied  → the budget-exhausted sentence is NOT written; the card says the wait is spent and names the
    predecessor plus the one remaining condition (its release pass has not run). No retry unit moves either way.
  * rule unmet      → exactly one sentence per episode, naming the unmet conjunct tokens, deduped by the shared
    durable once-seam rather than re-appended per dispatch (RUFU-643: an appending `logEntry` also bumps
    `updated_at`, which keeps the idle and merge-quiescence clocks open on a card whose only activity is saying
    it is stuck).
  * nothing provable (no marker, or a refused read) → the card keeps the sentence it always had, byte-for-byte.
    `overlap-wait-graph-routing.test.ts` pins that string and stays green: this change adds attribution, it does
    not reword an existing contract.

The last block answers "does the release reach execution" without inventing a second release authority: it is the
same pure classifier the board already consults (`evaluateUnclaimedGraphWork`), shown on the pre-release and
post-release row. While the marker stands, the deferral owner is `queue-release-sweep` (RUFU-1177's reachability
arm); once the release pass has cleared the marker and the queue gate, the SAME classifier routes the terminal
`step-execute` row to `execution-rearm` — RUFU-308's re-arm authority — which is the owner the released card was
never able to reach. No production file in that seam needed to change, and none did.
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TaskDetail, TaskStore, WorkflowWorkItem } from "@fusion/core";
import "./executor-test-helpers.js";
import { OVERLAP_WAIT_HOLD_VALUE } from "../workflows/workflow-graph-executor.js";
import { TaskExecutor } from "../executor.js";
import { createMockStore, resetExecutorMocks } from "./executor-test-helpers.js";
import { reconcileReleasedOverlapWaits } from "../self-healing/released-overlap-waits.js";
import { evaluateUnclaimedGraphWork, type UnclaimedGraphWorkInput } from "../workflows/unclaimed-graph-work.js";

const HOLDER_ID = "RUFU-HOLDER";
const WAITER_ID = "RUFU-WAITER";
const LANDED_SHA = "e5647959d14efe75bc6f88f662d102aa994f7541";

/** The exhaustion arm is only reached once this counter is at its ceiling. */
const BUDGET_EXHAUSTED = 2;

function result(overrides: { visitedNodeIds: string[]; context: Record<string, unknown> }) {
  return {
    disposition: "failed" as const,
    outcome: "failure" as const,
    visitedNodeIds: overrides.visitedNodeIds,
    context: overrides.context,
  };
}

function makeTask(overrides: Partial<TaskDetail> = {}): TaskDetail {
  const now = new Date().toISOString();
  return {
    id: WAITER_ID,
    title: "overlap waiter",
    description: "d",
    column: "in-progress",
    status: null,
    error: null,
    paused: false,
    userPaused: false,
    deletedAt: null,
    dependencies: [],
    steps: [],
    log: [],
    worktree: null,
    branch: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as unknown as TaskDetail;
}

/** The holder in the shape the census measured: `done`, no checkout, an attributed landed commit. */
function deliveredHolder(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return makeTask({
    id: HOLDER_ID,
    column: "done",
    overlapBlockedBy: null,
    mergeDetails: {
      mergeConfirmed: true,
      commitSha: LANDED_SHA,
      landedFiles: ["packages/engine/src/self-healing/released-overlap-waits.ts"],
      mergeTargetBranch: "main",
    },
    ...overrides,
  } as unknown as TaskDetail);
}

/**
 * A store whose `logEntryOnce` behaves like the durable seam: one append per dedupe key per window, every
 * later sighting suppressed. The mock store ships without the once-seam, and without it every card would
 * re-append forever — which is the behaviour this change removes, so the seam has to be real here.
 */
function onceSeamHarness() {
  const appended: { action: string; outcome?: string; dedupeKey: string }[] = [];
  const seen = new Set<string>();
  const logEntryOnce = vi.fn(async (_id: string, input: { action: string; outcome?: string; dedupeKey: string }) => {
    if (seen.has(input.dedupeKey)) return false;
    seen.add(input.dedupeKey);
    appended.push({ action: input.action, outcome: input.outcome, dedupeKey: input.dedupeKey });
    return true;
  });
  return { appended, logEntryOnce };
}

function harness(waiter: TaskDetail, holder: TaskDetail | null) {
  const store = createMockStore();
  const seam = onceSeamHarness();
  store.getTask.mockImplementation(async (id: string) => {
    if (id === waiter.id) return waiter;
    if (id === holder?.id) return holder;
    return null;
  });
  store.getSettings.mockResolvedValue({
    maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 15_000, autoMerge: true,
    globalPause: false, enginePaused: false,
  });
  store.getTaskWorkflowSelection = vi.fn(() => undefined);
  store.getTaskWorkflowSelectionAsync = vi.fn(async () => undefined);
  store.getWorkflowDefinition = vi.fn(async () => null);
  store.recordRunAuditEvent = vi.fn(async () => undefined);
  store.logEntry = vi.fn(async () => undefined);
  store.logEntryOnce = seam.logEntryOnce;
  store.updateTask.mockImplementation(async (_id: string, patch: Partial<TaskDetail>) => {
    Object.assign(waiter, patch);
  });
  const executor = new TaskExecutor(store, "/repo");
  const sentences = () => [
    ...store.logEntry.mock.calls.map((call: unknown[]) => String(call[1])),
    ...seam.appended.map((entry) => entry.action),
  ];
  return { executor, store, seam, waiter, holder, sentences };
}

const EXHAUSTED_OVERLAP_RUN = () => result({
  visitedNodeIds: ["steps#0:step-execute"],
  // A foreach template records under its CONTAINER key — the default coding workflow IS a foreach.
  context: { "node:steps:value": OVERLAP_WAIT_HOLD_VALUE },
});

async function dispatchExhaustedWait(env: ReturnType<typeof harness>) {
  await (env.executor as unknown as {
    handleGraphFailure(task: TaskDetail, result: unknown): Promise<void>;
  }).handleGraphFailure(env.waiter, EXHAUSTED_OVERLAP_RUN());
}

describe("the exhausted overlap arm names which conjunct is unmet", () => {
  beforeEach(() => {
    resetExecutorMocks();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses to call a spent wait unsatisfied: a delivered, checkout-free Done holder gets no budget-exhausted sentence", async () => {
    const waiter = makeTask({
      overlapBlockedBy: HOLDER_ID,
      graphResumeRetryCount: BUDGET_EXHAUSTED,
    });
    const env = harness(waiter, deliveredHolder());

    await dispatchExhaustedWait(env);

    const text = env.sentences().join("\n");
    // The original symptom: this sentence must no longer occur once a release face answers for the holder.
    expect(text).not.toContain("in-place retry budget exhausted");
    expect(text).not.toContain("still unsatisfied");
    // What replaces it, and what it states: the wait is spent, the holder is named, and the one remaining
    // condition is the pass that has not run — a different question with a different owner.
    expect(text).toContain("overlap wait is spent");
    expect(text).toContain(HOLDER_ID);
    expect(text).toContain("column done");
    expect(text).toContain("release pass");
  });

  it("charges nothing for either narration: no retry unit, no status, no error, no pause", async () => {
    const waiter = makeTask({ overlapBlockedBy: HOLDER_ID, graphResumeRetryCount: BUDGET_EXHAUSTED });
    const env = harness(waiter, deliveredHolder());

    await dispatchExhaustedWait(env);

    const patches = env.store.updateTask.mock.calls.map((call: unknown[]) => call[1] as Record<string, unknown>);
    expect(patches.filter((patch) => patch && Object.keys(patch).length)).toEqual([]);
    expect(env.waiter.status).toBeNull();
    expect(env.waiter.error).toBeNull();
    expect(env.waiter.column).toBe("in-progress");
  });

  it("names the unmet conjuncts when the wait really is owed, and only once per episode", async () => {
    const waiter = makeTask({ overlapBlockedBy: HOLDER_ID, graphResumeRetryCount: BUDGET_EXHAUSTED });
    // The holder is still executing and has delivered nothing: two conjuncts, both true, both nameable.
    const env = harness(waiter, deliveredHolder({
      column: "in-progress",
      worktree: "/repo/.fusion/worktrees/rufu-holder",
      mergeDetails: null,
    } as never));

    await dispatchExhaustedWait(env);
    await dispatchExhaustedWait(env);

    const refusal = env.sentences().filter((line) => line.includes("in-place retry budget exhausted"));
    expect(refusal).toHaveLength(1);
    expect(refusal[0]).toContain("holder-lane:wip");
    expect(refusal[0]).toContain("delivery-unproven");
    expect(refusal[0]).toContain(HOLDER_ID);
    // One append, one episode key. The second dispatch saw the same episode and wrote nothing.
    expect(env.seam.appended).toHaveLength(1);
    expect(env.seam.logEntryOnce).toHaveBeenCalledTimes(2);
  });

  it("keeps the pinned sentence byte-for-byte when the card carries no marker to attribute", async () => {
    const waiter = makeTask({ graphResumeRetryCount: BUDGET_EXHAUSTED, overlapBlockedBy: null, blockedBy: null });
    const env = harness(waiter, null);

    await dispatchExhaustedWait(env);

    // `overlap-wait-graph-routing.test.ts` pins this string; an unattributable refusal must not be reworded
    // into an attribution the pass cannot prove.
    expect(env.sentences()).toContain(
      "File-scope overlap wait is still unsatisfied — in-place retry budget exhausted; the card stays held until its predecessor releases",
    );
  });

  it("keeps the pinned sentence when the predecessor read itself refuses, and never throws over it", async () => {
    const waiter = makeTask({ overlapBlockedBy: HOLDER_ID, graphResumeRetryCount: BUDGET_EXHAUSTED });
    const env = harness(waiter, deliveredHolder());
    env.store.getTask.mockImplementation(async (id: string) => {
      if (id === waiter.id) return waiter;
      throw new Error("simulated store refusal on the predecessor read");
    });

    await expect(dispatchExhaustedWait(env)).resolves.toBeUndefined();

    expect(env.sentences()).toContain(
      "File-scope overlap wait is still unsatisfied — in-place retry budget exhausted; the card stays held until its predecessor releases",
    );
    expect(env.waiter.status).toBeNull();
  });
});

/*
FNXC:OverlapWaitWithheld 2026-12-02-04:20 (RUFU-1133):
The same reporting duty falls on the healing pass. Before this change a card whose reconciliation threw produced
one `log.warn` — and no board surface can read the engine log — so the card looked idle while its own History
said nothing. The notice is a witness, not a repair: no column, status, pause, or lease moves with it.
*/

/*
FNXC:OverlapWaitRelease 2026-12-03-16:41 (RUFU-1232 — a fake result must carry the fields the sweep reads):
The healing pass reads the terminal register (`terminalDischargedEpisodeIds`) off every reconciliation result, so
the full shape below is what "the pass reconciled a card" MEANS. It lives beside the fake on purpose: the sweep
reads these fields rather than probing them, and a fixture that quietly omits one does not model a partial
reconciliation — it models a different contract, and the reader cannot tell which field the sweep would have
consulted next. RUFU-1232 renamed `dischargedCount` → this pair, and an ad-hoc literal here silently turned a
green "it stayed silent" case into a TypeError inside the pass's own `catch`, which then narrated a deferral
that never happened.
*/
function reconciledResult(overrides: Record<string, unknown> = {}) {
  return {
    cancelledCount: 0, clearedBlockerIds: [], resumed: false,
    retiredCount: 0, retiredBlockerIds: [],
    terminalDischargedEpisodeIds: [], terminalDischargedBlockerTaskIds: [],
    unownedAgedCount: 0, cyclePartnerIds: [],
    ...overrides,
  };
}

describe("the overlap healing pass narrates the cards it could not reconcile", () => {
  function sweepStore(options: { reconcile: () => Promise<unknown> }) {
    const appended: { action: string; dedupeKey: string }[] = [];
    const seen = new Set<string>();
    const waiter = makeTask({ overlapBlockedBy: HOLDER_ID, status: "queued" });
    const store = {
      reconcileTaskOverlapWaits: vi.fn(options.reconcile),
      listPendingOverlapWaitTaskIds: vi.fn(async () => [] as string[]),
      listTasks: vi.fn(async () => [waiter]),
      getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false, autoMerge: true })),
      getTaskWorkflowSelection: vi.fn(() => undefined),
      getTaskWorkflowSelectionAsync: vi.fn(async () => undefined),
      getWorkflowDefinition: vi.fn(async () => null),
      logEntry: vi.fn(async () => undefined),
      logEntryOnce: vi.fn(async (_id: string, input: { action: string; dedupeKey: string }) => {
        if (seen.has(input.dedupeKey)) return false;
        seen.add(input.dedupeKey);
        appended.push({ action: input.action, dedupeKey: input.dedupeKey });
        return true;
      }),
    };
    return { store: store as unknown as TaskStore, waiter, appended };
  }

  it("writes one deduped History line when a card's reconciliation throws, and moves nothing", async () => {
    const { store, waiter, appended } = sweepStore({
      reconcile: () => Promise.reject(new Error("simulated reconciliation refusal")),
    });

    await reconcileReleasedOverlapWaits(store, () => false);
    await reconcileReleasedOverlapWaits(store, () => false);

    expect(appended).toHaveLength(1);
    expect(appended[0].dedupeKey).toMatch(/^overlap-wait-recovery-deferred:/);
    expect(appended[0].action).toContain("Overlap recovery deferred");
    // A witness is not a repair: no column, status, or pause was written by either pass.
    expect(waiter.column).toBe("in-progress");
    expect(waiter.status).toBe("queued");
  });

  it("stays silent for a card the pass actually reconciled", async () => {
    const { store, appended } = sweepStore({
      reconcile: async () => reconciledResult(),
    });

    await reconcileReleasedOverlapWaits(store, () => false);

    expect(appended).toEqual([]);
  });
});

/*
FNXC:OverlapWaitAttribution 2026-12-02-04:20 (RUFU-1133 — the release has to REACH execution):
Clearing a marker onto a card no claimant can pick up is the same operator-visible defect, so this is the
acceptance half of "release reaches execution", measured with the classifier the board already asks. RUFU-1177
made `status="queued"` + a blocker column defer to `queue-release-sweep` rather than fall through to the re-arm
route; that deferral is correct WHILE the wait is owed and is exactly what has to end when the release pass
clears both the marker and the queue gate. Nothing in this seam changed — the two rows are the release's own
output.
*/
describe("a released waiter reaches the execution re-arm owner", () => {
  const NOW = Date.parse("2026-12-02T00:00:00.000Z");
  const STALE = new Date(NOW - 20 * 60 * 1_000).toISOString();

  function item(overrides: Partial<WorkflowWorkItem> = {}): WorkflowWorkItem {
    return {
      id: "WI-1", runId: "RUN-1", taskId: WAITER_ID, nodeId: "step-execute", kind: "task",
      state: "failed", attempt: 0, retryAfter: null, deferredSince: null, leaseOwner: null,
      leaseExpiresAt: null, lastError: null, blockedReason: null, stableWorkflowRunId: "RUN-1",
      continuationSequence: 1, waitReason: null, sourceColumn: "in-progress", targetColumn: "in-progress",
      irHash: null, principalAgentId: null, workflowRole: "executor", authorityKind: "role-pool",
      nodeInstanceId: null, createdAt: STALE, updatedAt: STALE, ...overrides,
    } as WorkflowWorkItem;
  }

  function graphInput(overrides: Partial<UnclaimedGraphWorkInput> = {}): UnclaimedGraphWorkInput {
    return {
      task: {
        id: WAITER_ID, column: "in-progress", status: "queued", error: null, paused: false, userPaused: false,
        updatedAt: STALE, sourceMetadata: null, blockedBy: null, overlapBlockedBy: HOLDER_ID,
        autoMerge: true, hasDurableSpec: true,
      } as UnclaimedGraphWorkInput["task"],
      items: [item()],
      planningColumns: new Set(["todo"]),
      wipColumns: new Set(["in-progress"]),
      holdColumns: new Set(["hold"]),
      lanesReadable: true,
      liveness: "idle",
      drain: { windowLimit: 20, reachedByDueWindow: true, drainProgressAgeMs: 60_000 },
      nodeSeam: "step-execute",
      now: NOW,
      episode: null,
      ...overrides,
    };
  }

  it("defers to the queue-release sweep while the marker and the queue gate still stand", () => {
    expect(evaluateUnclaimedGraphWork(graphInput())).toMatchObject({
      code: "owned-elsewhere",
      owner: "queue-release-sweep",
    });
  });

  it("routes the failed step-execute row to execution-rearm once the release has cleared both", () => {
    // The two writes `reconcileTaskOverlapWaits` makes for this shape — marker null, queue gate null.
    const released = evaluateUnclaimedGraphWork(graphInput({
      task: {
        ...graphInput().task,
        overlapBlockedBy: null,
        status: null,
      } as UnclaimedGraphWorkInput["task"],
    }));
    expect(released).toMatchObject({ code: "terminal-node-orphan", action: "rearm", owner: "execution-rearm" });
  });

  it("routes a released waiter resting in the intake lane to triage's replan route", () => {
    // The other half of "reaches execution": the census's 107 waiters sit in the intake lane, where the
    // claimant is triage re-admitting a spec, not the executor re-arming a branch. Both are named owners;
    // neither is the `owned-elsewhere` wave the standing marker produced.
    const released = evaluateUnclaimedGraphWork(graphInput({
      task: {
        ...graphInput().task,
        column: "todo",
        overlapBlockedBy: null,
        status: null,
      } as UnclaimedGraphWorkInput["task"],
    }));
    expect(released).toMatchObject({ code: "terminal-node-orphan", action: "replan", owner: "triage" });
  });
});
