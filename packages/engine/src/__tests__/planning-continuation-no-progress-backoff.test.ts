import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowWorkItem } from "@fusion/core";
import {
  settlePlanningContinuationDispatch,
} from "../runtimes/in-process-runtime.js";
import {
  UNCLAIMED_GRAPH_WORK_DEFERRAL_REPEAT_MS,
  UNCLAIMED_GRAPH_WORK_STALENESS_MS,
  evaluateUnclaimedGraphWork,
  unclaimedWorkMeansStarved,
} from "../workflows/unclaimed-graph-work.js";
import { planningContinuationDispatchLeaseOwner } from "../agents/planning-execution-liveness.js";
import {
  noteWorkflowRunSuspended,
  resetWorkflowRunSuspendedNoticeState,
  runSuspendedNoticeSignature,
} from "../executor/run-suspended-notice.js";
import {
  NO_PROGRESS_RELEASE_ANNOUNCE_WINDOW_MS,
  noteNoProgressWorkflowWait,
  resetNoProgressWorkflowWaitState,
} from "../workflows/no-progress-release-episode.js";
import {
  NO_PROGRESS_RELEASE_DEFER_BASE_MS,
  NO_PROGRESS_RELEASE_DEFER_CEILING_MS,
  noProgressReleaseDeferralMs,
} from "../workflows/continuation-drain-constants.js";
import type { Logger } from "../logger.js";

/*
FNXC:WorkItemNoProgressBackoff 2026-11-19-01:32 (RUFU-642):
Symptom harness for the claim/release metronome measured on the skeny board. One `kind: "task"` continuation at
the `parse` node of a `todo -> in-progress` boundary is reported at 751 claims and releases in an hour (~4,8 s
cadence) with `attempt` never leaving 0, and the identical pair is measured directly on the card that produced
most of it (SKEN-007: 16 154 claims over ~40 h, a 1 066-row peak hour), so 751 is if anything an understatement.
The two durable rows per cycle are the runtime's own claim CAS and the release CAS in
`settlePlanningContinuationDispatch`, which wrote `retryAfter: null` and kicked.

RUFU-442 bounded only the NOTICE of this wait, and that is measured rather than inferred: SKEN-007
wrote 449 `task:workflow-run-suspended` rows against ~32 300 `workflowWorkItem:transition` rows on
the same item, about 72 : 1. So 71 of every 72 cycles are cycles whose restatement the notice window
deliberately suppressed. Every behavioural test below therefore drives the real notice call AND the
real observation record in production order, so a fix that only touches the notice path cannot pass.

The fake store mirrors the real CAS patch shape (`expectedState` / `expectedLeaseOwner`, and it
answers with the stored post-transition row) for the reason recorded in
`docs/solutions/test-failures/engine-overlap-file-scope-harness-cas-drift.md`: a fake that ignores
the owner fence makes every honest call look like a CAS loss, the seam silently degrades to
`"unchanged"`, and this file would go green while proving nothing.
*/

const TASK_ID = "SKEN-009";
const ITEM_ID = "2f14204e-f832-4cdc-896e-af5ca60aebad";
const HOUR_MS = 60 * 60_000;
const QUIET_LOGGER = () => ({ log: vi.fn(), warn: vi.fn(), debug: vi.fn() }) as unknown as Logger;

/** The production wait identity this card is measured on: node `parse`, capacity, todo->in-progress. */
const SUSPENSION_SIGNATURE = runSuspendedNoticeSignature({
  nodeId: "parse",
  reason: "capacity",
  fromColumn: "todo",
  toColumn: "in-progress",
});

function task(patch: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    column: "todo",
    description: TASK_ID,
    dependencies: [],
    createdAt: "2026-10-11T00:00:00.000Z",
    updatedAt: "2026-10-11T00:00:00.000Z",
    ...patch,
  } as Task;
}

/** The row as the release writes it back, plus the tag the live measured row still carries. */
function workItem(overrides: Partial<WorkflowWorkItem> = {}): WorkflowWorkItem {
  return {
    id: ITEM_ID,
    kind: "task",
    taskId: TASK_ID,
    nodeId: "parse",
    nodeInstanceId: "inst-1",
    runId: `${TASK_ID}:builtin:coding:continuation:parse:12`,
    state: "running",
    attempt: 0,
    leaseOwner: null,
    leaseExpiresAt: null,
    waitReason: "capacity",
    blockedReason: null,
    deferredSince: null,
    retryAfter: null,
    lastError: null,
    sourceColumn: "todo",
    targetColumn: "in-progress",
    ...overrides,
  } as unknown as WorkflowWorkItem;
}

interface HarnessOptions {
  task?: Task;
  /** Extra store members, used to install a hostile or absent History sink. */
  storeExtras?: Record<string, unknown>;
}

interface Harness {
  rows: Map<string, WorkflowWorkItem>;
  transitions: Array<{ fromState: string; toState: string }>;
  store: TaskStore;
  /** Mirrors `listDueWorkflowWorkItems`: state in (runnable,retrying), retryAfter null-or-past, lease free. */
  listDue: (now: number) => WorkflowWorkItem[];
  /** One production cycle: the graph observes the wait, then the dispatcher settles its claim. */
  cycle: (now: number, leaseOwner: string) => Promise<string>;
  /** True when the cycle's release asked for an immediate re-drain. */
  kicked: () => boolean;
}

function createHarness(opts: HarnessOptions = {}): Harness {
  const taskRow = opts.task ?? task();
  const rows = new Map<string, WorkflowWorkItem>();
  const transitions: Array<{ fromState: string; toState: string }> = [];

  const transitionWorkflowWorkItem = vi.fn(async (
    id: string,
    state: WorkflowWorkItem["state"],
    patch: Record<string, unknown> = {},
  ) => {
    const existing = rows.get(id);
    if (!existing) return null;
    const stateFence = patch.expectedState === undefined || existing.state === patch.expectedState;
    const ownerFence = patch.expectedLeaseOwner === undefined
      || existing.leaseOwner === patch.expectedLeaseOwner;
    // A CAS mismatch writes nothing at all: neither the row nor an audit transition.
    if (!stateFence || !ownerFence) return existing;
    transitions.push({ fromState: existing.state, toState: state });
    const { expectedState: _s, expectedLeaseOwner: _o, ...updates } = patch;
    const next = { ...existing, ...updates, state } as WorkflowWorkItem;
    rows.set(id, next);
    return next;
  });

  const store = {
    getTask: vi.fn(async () => taskRow),
    transitionWorkflowWorkItem,
    ...opts.storeExtras,
  } as unknown as TaskStore;

  const listDue = (now: number): WorkflowWorkItem[] => [...rows.values()].filter((row) => {
    if (row.state !== "runnable" && row.state !== "retrying") return false;
    if (row.retryAfter !== null && Date.parse(row.retryAfter) > now) return false;
    if (row.leaseExpiresAt !== null && Date.parse(row.leaseExpiresAt) > now) return false;
    return true;
  });

  let kicked = false;
  const cycle = async (now: number, leaseOwner: string): Promise<string> => {
    // Production order inside one dispatch: the graph's suspended disposition records the wait and
    // notes it for the notice, THEN the dispatcher settles the claim. The notice is what RUFU-442
    // bounded; the settle is what nobody bounded.
    noteNoProgressWorkflowWait(TASK_ID, SUSPENSION_SIGNATURE, now);
    noteWorkflowRunSuspended(QUIET_LOGGER(), TASK_ID, SUSPENSION_SIGNATURE, "harness", now);
    kicked = false;
    const outcome = await settlePlanningContinuationDispatch({
      store,
      taskId: TASK_ID,
      itemId: ITEM_ID,
      leaseOwner,
      now: () => now,
      kick: () => { kicked = true; },
    });
    return outcome;
  };

  return {
    rows,
    transitions,
    store,
    listDue,
    cycle,
    kicked: () => kicked,
  };
}

/** Claims a due row the way the drain's claim CAS leaves it, returning the owner to settle with. */
function claim(h: Harness, now: number): string | null {
  const due = h.listDue(now);
  if (due.length !== 1) return null;
  const leaseOwner = planningContinuationDispatchLeaseOwner({ id: ITEM_ID, attempt: due[0]!.attempt });
  h.rows.set(ITEM_ID, { ...due[0]!, state: "running", leaseOwner } as WorkflowWorkItem);
  return leaseOwner;
}

describe("no-progress claim/release metronome (RUFU-642)", () => {
  beforeEach(() => {
    resetWorkflowRunSuspendedNoticeState();
    resetNoProgressWorkflowWaitState();
  });

  it("reproduces the symptom: an unbounded release is due again one second later", async () => {
    // The pre-fix contract, pinned as the thing being removed: with no bound the item is re-claimable
    // on the next poll and the hour fills with transition rows. Proved by contrast with every test
    // below, which drives the same loop through the release bound.
    const h = createHarness();
    const start = Date.parse("2026-10-11T10:00:00.000Z");
    h.rows.set(ITEM_ID, workItem({ state: "runnable" }));

    const firstLease = planningContinuationDispatchLeaseOwner({ id: ITEM_ID, attempt: 0 });
    h.rows.set(ITEM_ID, workItem({ state: "running", leaseOwner: firstLease }));
    expect(await h.cycle(start, firstLease)).toBe("runnable");
    expect(h.rows.get(ITEM_ID)).toMatchObject({ state: "runnable", retryAfter: null, attempt: 0 });
    expect(h.kicked()).toBe(true);
    // A first occurrence is never held back, so it stays due immediately - today's exact behaviour.
    expect(h.listDue(start + 1).map((row) => row.id)).toEqual([ITEM_ID]);
  });

  it("stamps a strictly future, growing, capped retryAfter on a repeated identical wait", async () => {
    const h = createHarness();
    const start = Date.parse("2026-10-11T10:00:00.000Z");
    h.rows.set(ITEM_ID, workItem({ state: "runnable" }));

    let now = start;
    let previous = 0;
    let reachedCeiling = false;
    for (let pass = 0; pass < 7; pass += 1) {
      const leaseOwner = claim(h, now);
      expect(leaseOwner, `pass ${pass} should find the item due`).not.toBeNull();
      const outcome = await h.cycle(now, leaseOwner!);

      const row = h.rows.get(ITEM_ID)!;
      // The board row stays where it is: runnable, unleased, never a park.
      expect(row.state).toBe("runnable");
      expect(row.leaseOwner).toBeNull();

      if (pass === 0) {
        expect(outcome).toBe("runnable");
        expect(row.retryAfter).toBeNull();
        expect(h.kicked()).toBe(true);
        continue;
      }

      expect(outcome).toBe("runnable-deferred");
      expect(h.kicked(), "a deferred release must not ask for an immediate re-drain").toBe(false);
      expect(row.retryAfter).not.toBeNull();
      const waitMs = Date.parse(row.retryAfter!) - now;
      expect(waitMs).toBeGreaterThan(0);
      expect(waitMs).toBeLessThanOrEqual(NO_PROGRESS_RELEASE_DEFER_CEILING_MS);
      if (previous > 0 && previous < NO_PROGRESS_RELEASE_DEFER_CEILING_MS) {
        expect(waitMs).toBeGreaterThan(previous);
      }
      if (waitMs === NO_PROGRESS_RELEASE_DEFER_CEILING_MS) reachedCeiling = true;
      previous = waitMs;
      now = Date.parse(row.retryAfter!);
    }
    expect(reachedCeiling, "the ladder must saturate rather than grow without bound").toBe(true);
  });

  it("bounds a stalled item's durable transitions to the ladder's saturated rate over a simulated hour", async () => {
    const h = createHarness();
    const start = Date.parse("2026-10-11T10:00:00.000Z");
    h.rows.set(ITEM_ID, workItem({ state: "runnable" }));

    for (let now = start; now - start < HOUR_MS; now += 1_000) {
      const leaseOwner = claim(h, now);
      if (!leaseOwner) continue;
      await h.cycle(now, leaseOwner);
    }

    // The bound is COMPUTED from the exported ladder, never a magic number: at the saturated ceiling
    // one cycle costs two durable rows per ceiling interval, so `2 * HOUR / CEILING` is the worst rate
    // the design can hold. The second assertion pins it against the REPORTED 751 rows/hour (the
    // measured peak on the producing card was 1 066), so the regression this card exists for is what
    // the test fails on if the ladder is ever removed.
    const saturatedRowsPerHour = 2 * Math.floor(HOUR_MS / NO_PROGRESS_RELEASE_DEFER_CEILING_MS);
    expect(h.transitions.length).toBeLessThanOrEqual(saturatedRowsPerHour);
    expect(h.transitions.length).toBeLessThan(751 / 10);
    // Non-vacuous in the other direction too: the card kept being re-examined, it was just paced.
    expect(h.transitions.length).toBeGreaterThanOrEqual(4);
    expect(h.rows.get(ITEM_ID)?.state).toBe("runnable");
  });

  it("advances the ladder even when the wait's restatement was suppressed, which is the measured 72:1 shape", async () => {
    const h = createHarness();
    const start = Date.parse("2026-10-11T10:00:00.000Z");
    h.rows.set(ITEM_ID, workItem({ state: "runnable" }));

    // Walk RUFU-442's notice window closed so every cycle below is one its memo deliberately drops.
    let notices = 0;
    let now = start;
    const waits: number[] = [];
    for (let pass = 0; pass < 5; pass += 1) {
      const leaseOwner = claim(h, now);
      expect(leaseOwner).not.toBeNull();
      const isNewWait = noteWorkflowRunSuspended(
        QUIET_LOGGER(), TASK_ID, SUSPENSION_SIGNATURE, "harness", now,
      );
      if (isNewWait) notices += 1;
      noteNoProgressWorkflowWait(TASK_ID, SUSPENSION_SIGNATURE, now);
      await settlePlanningContinuationDispatch({
        store: h.store, taskId: TASK_ID, itemId: ITEM_ID, leaseOwner: leaseOwner!, now: () => now,
      });
      const row = h.rows.get(ITEM_ID)!;
      if (pass === 0) {
        // The first occurrence is never stamped, so the loop just steps to the next poll.
        now += 1_000;
        continue;
      }
      waits.push(Date.parse(row.retryAfter!) - now);
      now = Date.parse(row.retryAfter!);
    }

    // The notice stayed inside its window (one report per 5 min) while the release bound kept
    // deepening on every one of those suppressed cycles. That independence IS the fix.
    expect(notices).toBeLessThanOrEqual(2);
    expect(waits.length).toBe(4);
    for (let index = 1; index < waits.length; index += 1) {
      expect(waits[index]!).toBeGreaterThan(waits[index - 1]!);
    }
  });

  it("re-claims the item once its stamp expires instead of freezing it", async () => {
    const h = createHarness();
    const start = Date.parse("2026-10-11T10:00:00.000Z");
    h.rows.set(ITEM_ID, workItem({ state: "runnable" }));
    let leaseOwner = claim(h, start)!;
    await h.cycle(start, leaseOwner);

    const secondNow = start + 1_000;
    leaseOwner = claim(h, secondNow)!;
    await h.cycle(secondNow, leaseOwner);
    const expiresAt = Date.parse(h.rows.get(ITEM_ID)!.retryAfter!);
    expect(expiresAt).toBeGreaterThan(secondNow);
    // The due gate is the resumer: one millisecond before the stamp it is invisible, on it it is back.
    expect(h.listDue(expiresAt - 1).length).toBe(0);
    expect(h.listDue(expiresAt).map((row) => row.id)).toEqual([ITEM_ID]);
  });

  it("resets the ladder when the wait identity changes or the card progresses", async () => {
    const h = createHarness();
    const start = Date.parse("2026-10-11T10:00:00.000Z");
    h.rows.set(ITEM_ID, workItem({ state: "runnable" }));
    await h.cycle(start, claim(h, start)!);
    const secondNow = start + 1_000;
    await h.cycle(secondNow, claim(h, secondNow)!);
    expect(h.rows.get(ITEM_ID)?.retryAfter).not.toBeNull();

    // A DIFFERENT wait identity is a new condition and must report and release immediately.
    const stampAt = Date.parse(h.rows.get(ITEM_ID)!.retryAfter!);
    const leaseOwner = claim(h, stampAt)!;
    noteNoProgressWorkflowWait(TASK_ID, runSuspendedNoticeSignature({
      nodeId: "plan-review", reason: "capacity", fromColumn: "todo", toColumn: "in-progress",
    }), stampAt);
    await settlePlanningContinuationDispatch({
      store: h.store, taskId: TASK_ID, itemId: ITEM_ID, leaseOwner, now: () => stampAt,
    });
    expect(h.rows.get(ITEM_ID)?.retryAfter).toBeNull();
  });

  it("releases immediately, without a stamp, when the card progressed between two waits", async () => {
    // The card is still at the same node for the same reason, so only the ROW proves that it moved.
    // This is the `progressToken` arm: without it a card that crossed a boundary would inherit a
    // bound earned by a wait that is over, and the bound would cost latency to real work.
    const moving = task();
    const h = createHarness({ task: moving });
    const start = Date.parse("2026-10-11T10:00:00.000Z");
    h.rows.set(ITEM_ID, workItem({ state: "runnable" }));
    await h.cycle(start, claim(h, start)!);
    const secondNow = start + 1_000;
    await h.cycle(secondNow, claim(h, secondNow)!);
    expect(h.rows.get(ITEM_ID)?.retryAfter).not.toBeNull();

    const stampAt = Date.parse(h.rows.get(ITEM_ID)!.retryAfter!);
    const leaseOwner = claim(h, stampAt)!;
    Object.assign(moving, { column: "in-progress" });
    // Same node, same reason, same lease hand-back - and a row that is provably somewhere else now.
    const outcome = await h.cycle(stampAt, leaseOwner);
    expect(outcome).toBe("runnable");
    expect(h.rows.get(ITEM_ID)?.retryAfter).toBeNull();
    expect(h.kicked()).toBe(true);
  });

  it("releases immediately when the run did work instead of waiting again", async () => {
    // The other clearing arm: an observation is what keeps an episode alive. No note, no bound.
    const h = createHarness();
    const start = Date.parse("2026-10-11T10:00:00.000Z");
    h.rows.set(ITEM_ID, workItem({ state: "runnable" }));
    await h.cycle(start, claim(h, start)!);
    const secondNow = start + 1_000;
    await h.cycle(secondNow, claim(h, secondNow)!);
    expect(h.rows.get(ITEM_ID)?.retryAfter).not.toBeNull();

    const stampAt = Date.parse(h.rows.get(ITEM_ID)!.retryAfter!);
    const leaseOwner = claim(h, stampAt)!;
    h.rows.set(ITEM_ID, { ...h.rows.get(ITEM_ID)!, state: "running" } as WorkflowWorkItem);
    const outcome = await settlePlanningContinuationDispatch({
      store: h.store, taskId: TASK_ID, itemId: ITEM_ID, leaseOwner, now: () => stampAt,
    });
    expect(outcome).toBe("runnable");
    expect(h.rows.get(ITEM_ID)?.retryAfter).toBeNull();
  });

  it("never lets the bound reach a file-scope wait, which has its own owner", async () => {
    const queued = task({ status: "queued", overlapBlockedBy: "FN-9001" });
    const h = createHarness({ task: queued });
    const start = Date.parse("2026-10-11T10:00:00.000Z");
    h.rows.set(ITEM_ID, workItem({ state: "runnable" }));

    for (let pass = 0; pass < 4; pass += 1) {
      const now = start + pass * 1_000;
      const leaseOwner = claim(h, now);
      if (!leaseOwner) {
        h.rows.set(ITEM_ID, {
          ...h.rows.get(ITEM_ID)!, state: "runnable", leaseOwner: null, retryAfter: null,
        } as WorkflowWorkItem);
        continue;
      }
      expect(await h.cycle(now, leaseOwner)).toBe("waiting");
      const row = h.rows.get(ITEM_ID)!;
      expect(row.state).toBe("held");
      expect(row.retryAfter).toBeNull();
      expect(row.blockedReason).toBe("file-scope:FN-9001");
    }
  });

  it("keeps the measured row bookkeeping untouched: attempt 0, no deferredSince, tag preserved, never held", async () => {
    const h = createHarness();
    const start = Date.parse("2026-10-11T10:00:00.000Z");
    h.rows.set(ITEM_ID, workItem({ state: "runnable" }));
    for (let now = start; now - start < 3 * HOUR_MS; now += 1_000) {
      const leaseOwner = claim(h, now);
      if (leaseOwner) await h.cycle(now, leaseOwner);
    }
    const row = h.rows.get(ITEM_ID)!;
    expect(row.attempt).toBe(0);
    expect(row.deferredSince).toBeNull();
    expect(row.blockedReason).toBeNull();
    expect(row.waitReason).toBe("capacity");
    expect(row.state).toBe("runnable");
    expect(row.leaseOwner).toBeNull();
  });

  it("writes nothing at all when the release CAS loses", async () => {
    const h = createHarness();
    const start = Date.parse("2026-10-11T10:00:00.000Z");
    const owner = planningContinuationDispatchLeaseOwner({ id: ITEM_ID, attempt: 1 });
    h.rows.set(ITEM_ID, workItem({ state: "runnable", attempt: 1, leaseOwner: owner }));
    const before = h.transitions.length;
    // A stale callback settling against a successor's claim: no write, and no rung consumed.
    expect(await h.cycle(start, planningContinuationDispatchLeaseOwner({ id: ITEM_ID, attempt: 0 })))
      .toBe("unchanged");
    expect(h.transitions.length).toBe(before);
  });

  it.each([
    ["absent", {}],
    ["throwing", { logEntryOnce: () => { throw new Error("sink exploded"); } }],
    ["rejecting", { logEntryOnce: () => Promise.reject(new Error("sink rejected")) }],
    ["hanging", { logEntryOnce: () => new Promise<boolean>(() => { /* never settles */ }) }],
    ["late-settling", { logEntryOnce: () => new Promise<boolean>((resolve) => { setTimeout(() => resolve(true), 5_000); }) }],
  ])("a %s History sink cannot alter or delay the release", async (_label, storeExtras) => {
    const h = createHarness({ storeExtras });
    const start = Date.parse("2026-10-11T10:00:00.000Z");
    h.rows.set(ITEM_ID, workItem({ state: "runnable" }));
    await h.cycle(start, claim(h, start)!);
    const secondNow = start + 1_000;

    const settledAt = Date.now();
    const outcome = await h.cycle(secondNow, claim(h, secondNow)!);
    // The announce is fire-and-forget, so even a sink that never settles cannot hold the release open.
    expect(Date.now() - settledAt).toBeLessThan(1_000);
    expect(outcome).toBe("runnable-deferred");
    expect(h.rows.get(ITEM_ID)).toMatchObject({
      state: "runnable",
      retryAfter: new Date(secondNow + NO_PROGRESS_RELEASE_DEFER_BASE_MS).toISOString(),
    });
  });

  it("narrates the engaged bound on the card once per window and never per cycle", async () => {
    const logEntryOnce = vi.fn(async () => true);
    const h = createHarness({ storeExtras: { logEntryOnce } });
    const start = Date.parse("2026-10-11T10:00:00.000Z");
    h.rows.set(ITEM_ID, workItem({ state: "runnable" }));

    for (let now = start; now - start < 6 * HOUR_MS; now += 1_000) {
      const leaseOwner = claim(h, now);
      if (leaseOwner) await h.cycle(now, leaseOwner);
    }
    // Six saturated hours at a 15 min announce floor is a handful of lines, not one per cycle.
    expect(logEntryOnce).toHaveBeenCalled();
    expect(logEntryOnce.mock.calls.length).toBeLessThanOrEqual(
      Math.ceil(6 * HOUR_MS / NO_PROGRESS_RELEASE_ANNOUNCE_WINDOW_MS),
    );
    const [taskId, input] = logEntryOnce.mock.calls[0] as unknown as [string, { dedupeKey: string; windowMs: number }];
    expect(taskId).toBe(TASK_ID);
    expect(input.dedupeKey).toContain(TASK_ID);
    expect(input.windowMs).toBe(NO_PROGRESS_RELEASE_ANNOUNCE_WINDOW_MS);
    // The wait signature is IN the key, so a card that starts waiting on a DIFFERENT condition
    // announces immediately instead of being swallowed by the previous condition's window — the
    // same rule RUFU-393's `wip-admission-park:${signature}` key states.
    expect(input.dedupeKey).toContain(SUSPENSION_SIGNATURE);
    // ids and a fixed sentence only: no lease owner, no run id, no error prose.
    expect(input.dedupeKey).not.toContain("inst-1");
    expect(input.action).not.toContain("inst-1");
  });

  it("sizes the ladder against the constants it must not collide with", async () => {
    const { CAPACITY_REFUSAL_DEFER_MS, WORKFLOW_CONTINUATION_POLL_MS } = await import("../workflows/continuation-drain-constants.js");
    // Base is the existing capacity bound, not a newly sized number.
    expect(NO_PROGRESS_RELEASE_DEFER_BASE_MS).toBe(CAPACITY_REFUSAL_DEFER_MS);
    // Strictly under the unclaimed-work repeat window, so the two stamping owners stay disjoint.
    expect(NO_PROGRESS_RELEASE_DEFER_CEILING_MS).toBeLessThan(UNCLAIMED_GRAPH_WORK_DEFERRAL_REPEAT_MS);
    // Long enough to matter, short enough that a freed seam still re-claims inside a few polls.
    expect(NO_PROGRESS_RELEASE_DEFER_BASE_MS).toBeGreaterThan(10 * WORKFLOW_CONTINUATION_POLL_MS);
    // The History mirror must stay wider than the ladder's horizon or it fires per cycle.
    expect(NO_PROGRESS_RELEASE_ANNOUNCE_WINDOW_MS).toBeGreaterThan(NO_PROGRESS_RELEASE_DEFER_CEILING_MS);
    expect(noProgressReleaseDeferralMs(0)).toBe(0);
    expect(noProgressReleaseDeferralMs(1)).toBe(NO_PROGRESS_RELEASE_DEFER_BASE_MS);
    expect(noProgressReleaseDeferralMs(9)).toBe(NO_PROGRESS_RELEASE_DEFER_CEILING_MS);
  });

  it("keeps the observation upstream of every bound that could swallow it", () => {
    /*
    The whole fix rests on WHERE the wait is recorded: before RUFU-442's early return and before the
    `parkFacts.eligible` branch, because the measured `capacity` suspension carries no `park` at all
    and the memo path suppresses ~71 of 72 restatements. A later revision that moves the record
    downstream would keep every behavioural test here green (the harness calls the record directly),
    so the placement itself is asserted on the source.
    */
    const source = readFileSync(
      fileURLToPath(new URL("../executor/execute-workflow-graph.ts", import.meta.url)),
      "utf8",
    );
    const recordAt = source.indexOf("noteNoProgressWorkflowWait(");
    const noticeGateAt = source.indexOf("if (!isNewWait) return;");
    const parkBranchAt = source.indexOf("const parkFacts = suspension?.park;");
    expect(recordAt).toBeGreaterThan(-1);
    expect(parkBranchAt).toBeGreaterThan(-1);
    expect(recordAt).toBeLessThan(noticeGateAt);
    expect(recordAt).toBeGreaterThan(parkBranchAt);
  });

  it("leaves the release contract's own waiting arm byte-identical, including its kick suppression", async () => {
    // `file-scope-continuation-wait.test.ts` owns this behaviour in depth; the assertion here is only
    // that widening the union did not disturb the arm that already existed.
    const h = createHarness({ task: task({ status: "queued", blockedBy: "FN-9002" }) });
    const start = Date.parse("2026-10-11T10:00:00.000Z");
    h.rows.set(ITEM_ID, workItem({ state: "runnable" }));
    expect(await h.cycle(start, claim(h, start)!)).toBe("waiting");
    expect(h.kicked()).toBe(false);
    expect(h.rows.get(ITEM_ID)).toMatchObject({
      state: "held", retryAfter: null, blockedReason: "dependency:FN-9002",
    });
  });
});

/*
FNXC:WorkItemNoProgressBackoff 2026-11-19-19:44 (RUFU-642):
Coherence proofs, asked for because the bound stamps a field (`retryAfter`) that TWO other seams read:
`evaluateUnclaimedGraphWork` (RUFU-1050, which bounds work that was never claimed) and the stranded
reclaim sweep. A behavioural green suite proves the bound works; only these prove it does not turn a
stalled card into somebody else's repair target. Each tag is asked against the REAL pure seam rather
than a re-derivation of its rules.
*/
const CLS_NOW = Date.parse("2026-10-11T02:00:00.000Z");
const PLANNING_LANES = new Set(["todo"]);
const WIP_LANES = new Set(["in-progress"]);

/** The classifier's input for the row exactly as the release bound leaves it. */
function classifierInput(row: WorkflowWorkItem, card: Partial<Task> = {}) {
  return {
    task: {
      id: TASK_ID,
      column: "todo",
      status: null,
      error: null,
      paused: false,
      userPaused: false,
      updatedAt: "2026-10-11T00:00:00.000Z",
      autoMerge: true,
      hasDurableSpec: true,
      ...card,
    },
    items: [row],
    planningColumns: PLANNING_LANES,
    wipColumns: WIP_LANES,
    lanesReadable: true,
    liveness: "idle" as const,
    drain: { windowLimit: 20, reachedByDueWindow: true, drainProgressAgeMs: null },
    nodeSeam: "plan-review",
    now: CLS_NOW,
    episode: null,
  };
}

/** A row the bound stamped: runnable, unleased, future `retryAfter`, and `deferredSince` still NULL. */
function stampedRow(waitReason: "capacity" | "planning" | null): WorkflowWorkItem {
  return workItem({
    state: "runnable",
    waitReason,
    retryAfter: new Date(CLS_NOW + NO_PROGRESS_RELEASE_DEFER_CEILING_MS).toISOString(),
    leaseOwner: null,
    leaseExpiresAt: null,
    deferredSince: null,
  });
}

describe("no-progress bound stays coherent with the unclaimed-work classifier (RUFU-642)", () => {
  it.each([
    ["capacity", "hold-release-sweep"],
    ["planning", "wake-seams"],
    [null, "stranded-continuation-reclaim"],
  ] as const)("a %s-tagged stamped row answers %s with action none, not starvation", (tag, owner) => {
    const decision = evaluateUnclaimedGraphWork(classifierInput(stampedRow(tag)));
    // `owned-elsewhere` with the per-tag owner is the whole claim: the classifier reads the stamp as a
    // bounded wait somebody else owns, so a stalled-but-bounded card never becomes a repair target.
    expect(decision).toMatchObject({ code: "owned-elsewhere", action: "none", owner, itemState: "runnable" });
    expect(unclaimedWorkMeansStarved(decision)).toBe(false);
  });

  it("stays out of the classifier's repeat window because the anchor it never writes is NULL", () => {
    // The arithmetic behind "the ceiling must stay under UNCLAIMED_GRAPH_WORK_DEFERRAL_REPEAT_MS",
    // and the counter-proof that the disjointness is the NULL anchor rather than luck: give the SAME
    // 6-minute stamp a `deferredSince` older than that horizon and the classifier does reach
    // `deferred-repeating` and does redrive. Writing that column here would mint a second owner for a
    // wait the stranded sweep already owns, which is why the release never touches it.
    const withoutAnchor = evaluateUnclaimedGraphWork(classifierInput(stampedRow("planning")));
    expect(withoutAnchor).toMatchObject({ code: "owned-elsewhere", action: "none" });

    const withAnchor = evaluateUnclaimedGraphWork(classifierInput(workItem({
      state: "runnable",
      waitReason: "planning",
      retryAfter: new Date(CLS_NOW + NO_PROGRESS_RELEASE_DEFER_CEILING_MS).toISOString(),
      leaseOwner: null,
      leaseExpiresAt: null,
      deferredSince: new Date(CLS_NOW - UNCLAIMED_GRAPH_WORK_DEFERRAL_REPEAT_MS - 1_000).toISOString(),
    })));
    expect(withAnchor).toMatchObject({ code: "deferred-repeating", action: "redrive", owner: "this-pass" });
    // The ladder's ceiling is what keeps the two windows from overlapping even at saturation.
    expect(NO_PROGRESS_RELEASE_DEFER_CEILING_MS).toBeLessThan(UNCLAIMED_GRAPH_WORK_DEFERRAL_REPEAT_MS);
  });

  it("never reads or writes RUFU-393's wipAdmissionStall episode, which owns a different refusal", async () => {
    /*
    Three owners, three fields: this bound keys a process-local map and stamps `retryAfter`; RUFU-393's
    park owns `sourceMetadata.wipAdmissionStall` and covers a refusal that never claimed the row. A card
    can carry both at once, so the release must leave that episode byte-identical and must not gain a
    task write that could reach it.
    */
    const stall = {
      code: "move-rejected-or-no-slot",
      firstAt: "2026-10-11T00:00:00.000Z",
      lastAt: "2026-10-11T01:00:00.000Z",
      stallCount: 8,
      poolId: "pool-1",
    };
    const planted = { wipAdmissionStall: JSON.parse(JSON.stringify(stall)), unrelated: "keep-me" };
    const updateTask = vi.fn(async () => null);
    const h = createHarness({
      task: task({ sourceMetadata: JSON.parse(JSON.stringify(planted)) }),
      storeExtras: { updateTask },
    });
    const start = Date.parse("2026-10-11T01:00:00.000Z");
    h.rows.set(ITEM_ID, workItem({ state: "runnable" }));

    await h.cycle(start, claim(h, start)!);
    const secondNow = start + 1_000;
    expect(await h.cycle(secondNow, claim(h, secondNow)!)).toBe("runnable-deferred");
    expect(h.rows.get(ITEM_ID)!.retryAfter).not.toBeNull();
    // The work item never carries the episode, and the release performed no task write at all.
    expect(JSON.stringify(h.rows.get(ITEM_ID))).not.toContain("wipAdmissionStall");
    expect(updateTask).not.toHaveBeenCalled();
    // The carrier file never even names that key, so a later edit cannot start reading it silently.
    const leaf = readFileSync(
      fileURLToPath(new URL("../workflows/no-progress-release-episode.ts", import.meta.url)),
      "utf8",
    );
    expect(leaf).not.toContain("wipAdmissionStall");
  });
});
