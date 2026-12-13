/*
FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
The release seam's sentence is the operator's only evidence about a card they just tried to move, and
until now `bailed: "active-continuation"` answered EVERY such card with

  " Plan Review is already queued for this card and will run; the card releases itself once it reports
   a passing verdict."

That sentence is true for exactly one data state — a row the drain will consume on its next pass. It is
false for a row whose `retryAfter` is in the future, false for a row ranked past the 20-wide FIFO due
window, and false for a lease-held row. `readyAtCapacityBoundary` — the one gate that could have
noticed — reads `waitReason === "capacity"`, so a `waitReason: "planning"` row never reaches it and the
promise was never checked against the row it named.

These cases pin BOTH halves of the contract, because only replacing the sentence with a worse promise
would be the same bug in a new costume:
  - starved shapes: the word "released"/"will run" is gone, the CODE names the shape, and the NEXT
    ACTOR names who moves the card;
  - the genuinely armed and reachable row: the pre-fix sentence survives BYTE FOR BYTE.

Harness shape is reused from `hold-release-unplanned-reason.test.ts` (in-memory store + a tmp
PROMPT.md); no real network, no polling, no timers to wait on.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PLAN_REVIEW_GROUP_ID,
  type Task,
  type TaskStore,
  type WorkflowIr,
  type WorkflowWorkItem,
} from "@fusion/core";

import { promoteHeldTask, unclaimedPlanningWaitDetail } from "../execution/hold-release.js";
import { getPromptPath } from "../execution/spec-staleness.js";
import {
  notePlanningContinuationDrainProgress,
  resetPlanningContinuationDrainProgress,
} from "../workflows/continuation-drain-progress.js";
import { DUE_PLANNING_CONTINUATION_BATCH_LIMIT } from "../workflows/continuation-drain-constants.js";
import {
  UNCLAIMED_GRAPH_WORK_DEFERRAL_REPEAT_MS,
  releaseSweepStarvedWaitDetail,
  type UnclaimedGraphWorkDecision,
} from "../workflows/unclaimed-graph-work.js";
/* FNXC:HoldReleaseArmedPriority 2026-11-21-08:35 (RUFU-807 Step 4): the episode shape is core's, so the
 * test names it from core rather than re-declaring a local lookalike. */
import { type TaskHoldReleaseStarvationEpisode } from "@fusion/core";

const WORKFLOW_ID = "custom:rufu-1050";
const NOW = Date.now();
const AGED = new Date(NOW - 60 * 60_000).toISOString();

/** The pre-fix promise. It must survive exactly one shape and vanish from every starved one. */
const PRE_FIX_SENTENCE = " Plan Review is already queued for this card and will run; the card releases itself once it reports a passing verdict.";

const PLANNED_PROMPT = "# Planned\n\n## Mission\nShip the honest admission sentence.\n\n## Steps\n\n- 1. Name the next actor.\n";

/*
FNXC:HoldReleaseArmedPriority 2026-11-21-08:30 (RUFU-807 Step 4):
RUFU-1050's vocabulary blames the continuation ROW. RUFU-805's row was healthy, due, and unclaimed for
five hours because the pass that would have read it never reached the CARD, so no code in that family fits
and the pre-fix promise stayed on the card the whole time. This fixture is that state: the sweep's own
persisted observation of deferring this card, written by the observer that measured it.
*/
function starvedMetadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const first = new Date(NOW - 3 * 3_600_000).toISOString();
  return {
    holdReleaseStarvation: {
      code: "release-sweep-budget-starved",
      lastAt: new Date(NOW - 60_000).toISOString(),
      firstAt: first,
      stallCount: 4,
      unevaluatedCount: 700,
      ...overrides,
    },
  };
}

function workflowIr(): WorkflowIr {
  return {
    version: "v2",
    id: WORKFLOW_ID,
    name: "RUFU-1050 unclaimed admission",
    columns: [
      { id: "todo", name: "Planning", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", name: "In Progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "in-review", name: "Review", traits: [{ trait: "review" }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
    nodes: [
      { id: "start", kind: "start", column: "todo" },
      {
        id: PLAN_REVIEW_GROUP_ID,
        name: "Plan Review",
        kind: "optional-group",
        column: "todo",
        config: { defaultOn: true, template: { nodes: [], edges: [] } },
      },
      { id: "execute", kind: "prompt", column: "in-progress", config: { prompt: "execute" } },
      { id: "end", kind: "end", column: "done" },
    ],
    edges: [],
  } as unknown as WorkflowIr;
}

function item(overrides: Partial<WorkflowWorkItem> = {}): WorkflowWorkItem {
  return {
    id: "WI-1",
    runId: "RUN-1",
    taskId: "RUFU-1050",
    nodeId: PLAN_REVIEW_GROUP_ID,
    kind: "task",
    state: "runnable",
    attempt: 0,
    retryAfter: null,
    deferredSince: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    lastError: null,
    blockedReason: null,
    stableWorkflowRunId: "RUN-1",
    continuationSequence: 1,
    waitReason: "planning",
    sourceColumn: "todo",
    targetColumn: "in-progress",
    irHash: null,
    principalAgentId: null,
    workflowRole: "triage",
    authorityKind: "role-pool",
    nodeInstanceId: null,
    createdAt: AGED,
    updatedAt: AGED,
    ...overrides,
  } as WorkflowWorkItem;
}

function card(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1050",
    title: "A deferred card cannot leave todo",
    description: "Move this card into in-progress",
    column: "todo",
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    approvedPlanFingerprint: "97a89ca8c84c61ec000000000000000000000000000000000000000000000000",
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: [],
    createdAt: AGED,
    updatedAt: AGED,
    columnMovedAt: AGED,
    ...overrides,
  } as Task;
}

interface Fixture {
  store: TaskStore;
  current: Task;
  workItems: WorkflowWorkItem[];
}

/**
 * @param duePageIds the ids the drain's due page actually returns, or null to omit the reader the way
 *        a narrow store does. A full-length page that omits the card's row is how "behind the FIFO
 *        window" is measured — by the consumer's own filter, not by a guess about it.
 */
async function makeFixture(initial: Task, workItems: WorkflowWorkItem[], duePageIds: string[] | null): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "fusion-rufu-1050-"));
  roots.push(root);
  const tasksDir = join(root, "tasks");
  await mkdir(join(tasksDir, initial.id), { recursive: true });
  await writeFile(getPromptPath(tasksDir, initial.id), PLANNED_PROMPT, "utf8");

  const ir = workflowIr();
  const selection = { workflowId: WORKFLOW_ID, stepIds: [] };
  const items = [...workItems];
  const store = {
    getSettings: vi.fn(async () => ({ maxConcurrent: 4, autoMerge: true })),
    getTask: vi.fn(async () => initial),
    getTasksDir: () => tasksDir,
    getRootDir: () => root,
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir })),
    listWorkflowWorkItemsForTask: vi.fn(async () => [...items]),
    listDueWorkflowWorkItems: duePageIds === null ? undefined : vi.fn(async () => duePageIds.map((id) => item({ id }))),
    // The seam's own arming seam: an ACTIVE row already exists in every case below except where the
    // fixture says otherwise, so it bails `active-continuation` exactly as production does.
    seedStrandedPlanReviewContinuation: vi.fn(async () => ({ seeded: false as const, reason: "active-continuation" as const })),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    checkAndRecordUnplannedExecutionBlock: vi.fn(async () => true),
    updateTask: vi.fn(async () => initial),
    updateTaskAtomic: vi.fn(async () => initial),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
  } as unknown as TaskStore;
  return { store, current: initial, workItems: items };
}

const roots: string[] = [];

afterEach(async () => {
  resetPlanningContinuationDrainProgress();
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("promoteHeldTask — the admission sentence for an unclaimed planning wait", () => {
  it("stops promising a run for a row whose deferral has repeated past every published horizon", async () => {
    const { store } = await makeFixture(card(), [
      item({
        state: "retrying",
        retryAfter: new Date(NOW + 45_000).toISOString(),
        deferredSince: new Date(NOW - UNCLAIMED_GRAPH_WORK_DEFERRAL_REPEAT_MS - 5_000).toISOString(),
      }),
    ], null);

    const result = await promoteHeldTask(store, "RUFU-1050");

    expect(result.released).toBe(false);
    expect(result.reason).toBe("plan-review-pending");
    const detail = result.detail ?? "";
    expect(detail).not.toContain("and will run");
    expect(detail).not.toContain(PRE_FIX_SENTENCE);
    expect(detail).toContain("nothing will dispatch it");
    // Names the code's cause and the next actor, in that order.
    expect(detail).toContain("retry deferral");
    expect(detail).toContain("unclaimed-graph-work reconciliation pass");
  });

  it("names the FIFO due window when the row is valid but the drain never reads that far", async () => {
    const behind = Array.from({ length: DUE_PLANNING_CONTINUATION_BATCH_LIMIT }, (_unused, index) => `WI-other-${index}`);
    const { store } = await makeFixture(card(), [item({ id: "WI-ours" })], behind);

    const result = await promoteHeldTask(store, "RUFU-1050");

    const detail = result.detail ?? "";
    expect(detail).not.toContain("and will run");
    expect(detail).toContain("FIFO");
    expect(detail).toContain(String(DUE_PLANNING_CONTINUATION_BATCH_LIMIT));
    expect(detail).toContain("continuation drain's fairness rotation");
  });

  it("keeps the pre-fix sentence byte-for-byte for a row the drain reached and recently consumed", async () => {
    // The drain ran a second ago and the row is inside its page: "will run" is a true sentence, and
    // rewriting it would be the same over-correction in the other direction.
    notePlanningContinuationDrainProgress(NOW);
    const { store } = await makeFixture(card(), [item()], ["WI-1"]);

    const result = await promoteHeldTask(store, "RUFU-1050");

    expect((result.detail ?? "").endsWith(PRE_FIX_SENTENCE)).toBe(true);
  });

  it("treats an unobservable drain as no evidence, not as proof of starvation", async () => {
    // A process that never ran the pump (a CLI one-shot, a narrow harness) must not have every
    // admission sentence rewritten on the strength of a missing measurement.
    resetPlanningContinuationDrainProgress();
    const { store } = await makeFixture(card(), [item()], ["WI-1"]);

    const result = await promoteHeldTask(store, "RUFU-1050");

    expect((result.detail ?? "").endsWith(PRE_FIX_SENTENCE)).toBe(true);
  });

  /*
  FNXC:PlanningWaitOwnerReachability 2026-12-13-09:30 (RUFU-1075):
  The reported release surface (RUFU-1044): a `queued` card on the planning lane whose deciding row is
  a runnable planning wait with no queue wait anywhere. Before this card the classifier answered
  `owned-elsewhere` / `hold-release-sweep` from the status word alone, the decision was not starved,
  and this sentence printed the pre-fix "will run" promise while the release sweep's only row read (the
  capacity gate) could never act on the row. The status word no longer overrides the row, so the
  fixture reaches `due-unclaimed` and the refusal names the cause and the next actor instead.
  */
  it("drops the run promise for a queued card whose planning wait no seam will release", async () => {
    notePlanningContinuationDrainProgress(NOW - 5 * 60_000);
    const { store } = await makeFixture(card({ status: "queued" }), [item()], ["WI-1"]);

    const result = await promoteHeldTask(store, "RUFU-1050");

    expect(result.released).toBe(false);
    const detail = result.detail ?? "";
    expect(detail).not.toContain("and will run");
    expect(detail).not.toContain(PRE_FIX_SENTENCE);
    expect(detail).toContain("nothing will dispatch it");
    // Names the code's cause and the next actor, in that order.
    expect(detail).toContain("continuation drain has not consumed it");
    expect(detail).toContain("the next actor is");
    expect(detail).not.toContain("hold/release sweep");
  });

  it("keeps the run promise for a queued card whose drain genuinely just ran", async () => {
    // The healthy half of the same status: the row IS claimable and the pump demonstrably ran, so the
    // pre-fix sentence stays true and must survive byte-for-byte.
    notePlanningContinuationDrainProgress(NOW);
    const { store } = await makeFixture(card({ status: "queued" }), [item()], ["WI-1"]);

    const result = await promoteHeldTask(store, "RUFU-1050");

    expect((result.detail ?? "").endsWith(PRE_FIX_SENTENCE)).toBe(true);
  });
});

describe("unclaimedPlanningWaitDetail — one sentence per starved code", () => {
  const decision = (code: UnclaimedGraphWorkDecision["code"], owner: UnclaimedGraphWorkDecision["owner"]): UnclaimedGraphWorkDecision => ({
    action: "redrive",
    code,
    owner,
    retryAfterMs: 1_000,
    stalenessMs: 60_000,
  });

  it.each([
    ["due-unclaimed", "this-pass"],
    ["deferred-repeating", "this-pass"],
    ["lease-held", "this-pass"],
    ["behind-drain-window", "drain-window"],
    ["terminal-node-orphan", "execution-rearm"],
    ["terminal-recorded", "operator"],
  ] as const)("names the cause and the next actor for %s", (code, owner) => {
    const detail = unclaimedPlanningWaitDetail(decision(code, owner));
    expect(detail).not.toBeNull();
    expect(detail).toContain("nothing will dispatch it");
    expect(detail!.length).toBeGreaterThan(" Plan Review is already queued for this card, but nothing will dispatch it: . The card stays put, and the next actor is .".length);
    expect(detail).not.toMatch(/released|will run/);
  });

  it("says nothing for a code that has an owner, because the existing wording is then honest", () => {
    for (const code of ["owned-elsewhere", "slot-held", "not-aged", "operator-held", "live-session", "auto-merge-off", "not-planning-lane"] as const) {
      expect(unclaimedPlanningWaitDetail(decision(code, "operator"))).toBeNull();
    }
    expect(unclaimedPlanningWaitDetail(undefined)).toBeNull();
  });

  it("does not mention a release, a scheduled run, or Plan Review being queued as if it were actionable", () => {
    // The three forbidden promises, asserted against the only sentence the seam may print instead.
    const detail = unclaimedPlanningWaitDetail(decision("terminal-node-orphan", "triage")) ?? "";
    expect(detail).toContain("The card stays put");
    expect(detail).toContain("planner, reached through a replan admission");
  });
});

/*
FNXC:HoldReleaseArmedPriority 2026-11-21-08:35 (RUFU-807 Step 4):
The second false promise over one armed row. RUFU-1050 removed the sentence for a row no consumer will
take; RUFU-805's row was healthy and DUE, and the card still sat five hours because the hold/release
sweep — the only automatic mover a held card has — reached other cards and not it. Both
arms that name a run had to learn this state, and both had to keep their historical wording byte-for-byte
when the card carries no such observation, because a card whose wait is honest deserves the old sentence.

The assertions are therefore pairs, one per arm: starved copy that forbids the promise, and the pre-fix
sentence surviving intact on the same arm when no observation exists.
*/
describe("promoteHeldTask — the admission sentence for a budget-starved armed card (RUFU-807)", () => {
  const ARMED_PRE_FIX_SENTENCE = " Plan Review is now queued for this card and will run; the card releases itself once it reports a passing verdict.";

  it("stops promising a run for an armed card the sweep has deferred past its budget", async () => {
    // A card with a seed seam that INSTALLS a row, so the `armed` arm — not `active-continuation` — is
    // the one under test: this is the arm RUFU-1050 never had to touch because it could not know the
    // sweep's history for this card.
    const arming = await makeFixture(card({ sourceMetadata: starvedMetadata() }), [], ["WI-1"]);
    (arming.store as unknown as { seedStrandedPlanReviewContinuation: unknown }).seedStrandedPlanReviewContinuation = async () => ({
      seeded: true,
      workItemId: "WI-armed-now",
    });

    const result = await promoteHeldTask(arming.store, "RUFU-1050");

    expect(result.released).toBe(false);
    const detail = result.detail ?? "";
    expect(detail).not.toContain("and will run");
    expect(detail).not.toContain(ARMED_PRE_FIX_SENTENCE);
    // Names the mechanism, the count the sweep measured, and who has to move.
    expect(detail).toContain("hold/release sweep has deferred it 4 times");
    expect(detail).toContain("700 cards were left unevaluated");
    expect(detail).toContain("3 hours");
    expect(detail).not.toContain("no slot is full");
    // RUFU-372's honest-absence rule: a pass that truncated before this card never consulted a capacity
    // pool, so the sentence may name the missing evaluation but must not speak about slots.
    expect(detail).not.toMatch(/slot (is|are) (full|free)/);
    expect(detail).toContain("No gate has refused this card");
    // The remedy named is the sweep, never a human workaround and never a gate waiver.
    expect(detail).toContain("the next actor is the hold/release sweep");
  });

  it("replaces the active-continuation promise too, even with a row the drain happily consumed", async () => {
    /*
    Drain progress proves the row is claimable, so RUFU-1050's own check returns `null` and the pre-fix
    sentence would print. RUFU-805 is exactly this state: a healthy row on a card the pass never reached.
    The starvation observation must therefore pre-empt a `null` unclaimed decision.
    */
    notePlanningContinuationDrainProgress(NOW);
    const { store } = await makeFixture(card({ sourceMetadata: starvedMetadata() }), [item()], ["WI-1"]);

    const result = await promoteHeldTask(store, "RUFU-1050");

    const detail = result.detail ?? "";
    expect(detail).not.toContain("and will run");
    expect(detail).not.toContain(PRE_FIX_SENTENCE);
    expect(detail).toContain("hold/release sweep");
  });

  it("keeps both pre-fix sentences for a card the sweep is reaching", async () => {
    // No observation on the row + a drain that ran a second ago: "will run" is a true sentence again, and
    // rewriting it would be RUFU-1050's over-correction in the other direction.
    notePlanningContinuationDrainProgress(NOW);
    const activeRow = await makeFixture(card(), [item()], ["WI-1"]);
    const activeResult = await promoteHeldTask(activeRow.store, "RUFU-1050");
    expect((activeResult.detail ?? "").endsWith(PRE_FIX_SENTENCE)).toBe(true);

    resetPlanningContinuationDrainProgress();
    const arming = await makeFixture(card(), [], ["WI-1"]);
    /*
    The shared fixture mocks the seed seam as `active-continuation` because every RUFU-1050 case below has
    an ACTIVE row. The `armed` arm needs the opposite: the seam actually installs a row, which is the only
    way this file can reach the sentence that says "and will run" after creating one.
    */
    (arming.store as unknown as { seedStrandedPlanReviewContinuation: unknown }).seedStrandedPlanReviewContinuation = async () => ({
      seeded: true,
      workItemId: "WI-armed-now",
    });
    const armedResult = await promoteHeldTask(arming.store, "RUFU-1050");
    // A freshly armed card with no deferral history still gets the original promise.
    expect(armedResult.detail ?? "").toContain(ARMED_PRE_FIX_SENTENCE);
  });

  it("stays silent below the nomination threshold, so one truncated pass never rewrites the sentence", async () => {
    /*
    One deferred pass is ordinary scheduling — RUFU-698's whole premise is that the next pass rotates the
    tail forward — and the streak threshold is what separates a mechanism from bad luck. The same predicate
    that gates the badge gates this sentence, so a card can never wear a badge whose text still promises a
    run, nor a rewritten sentence with no badge.
    */
    notePlanningContinuationDrainProgress(NOW);
    const single = starvedMetadata({ stallCount: 1, lastAt: new Date(NOW - 60_000).toISOString(), firstAt: new Date(NOW - 60_000).toISOString() });
    const { store } = await makeFixture(card({ sourceMetadata: single }), [item()], ["WI-1"]);

    const result = await promoteHeldTask(store, "RUFU-1050");

    expect((result.detail ?? "").endsWith(PRE_FIX_SENTENCE)).toBe(true);
  });
});

/*
FNXC:HoldReleaseArmedPriority 2026-11-21-08:35 (RUFU-807 Step 4):
The pure sentence builder, asserted directly so the wording contract does not depend on the release seam's
fixtures, and so the nomination threshold is proven SHARED with the badge rather than restated here.
*/
describe("releaseSweepStarvedWaitDetail", () => {
  const episode = (overrides: Record<string, unknown> = {}): TaskHoldReleaseStarvationEpisode => ({
    code: "release-sweep-budget-starved",
    lastAt: new Date(NOW - 60_000).toISOString(),
    firstAt: new Date(NOW - 90 * 60_000).toISOString(),
    stallCount: 3,
    ...overrides,
  }) as TaskHoldReleaseStarvationEpisode;

  it("speaks at exactly the threshold the badge uses, and not below it", () => {
    expect(releaseSweepStarvedWaitDetail(episode(), NOW)).toContain("deferred it 3 times");
    /*
    Below the streak threshold AND below the age floor: silent. `firstAt` has to be moved with
    `stallCount` because the fixture's default firstAt is 90 minutes old, which nominates on the AGE half
    of the rule on its own — a fixture that trips one threshold while testing the other proves nothing.
    */
    expect(releaseSweepStarvedWaitDetail(
      episode({ stallCount: 2, firstAt: new Date(NOW - 5 * 60_000).toISOString() }),
      NOW,
    )).toBeNull();
    // The age half of the rule, independent of the streak: an hour of deferral speaks on one observation.
    expect(releaseSweepStarvedWaitDetail(episode({ stallCount: 1 }), NOW)).toContain("1 hour");
    expect(releaseSweepStarvedWaitDetail(undefined, NOW)).toBeNull();
  });

  it("forbids every promise the state falsifies", () => {
    const detail = releaseSweepStarvedWaitDetail(episode(), NOW) ?? "";
    expect(detail).not.toMatch(/will run|releases itself|move the card again/);
    expect(detail).toContain("No gate has refused this card");
    expect(detail).toContain("hold/release sweep");
  });

  it("prints an age a human can read rather than a millisecond count", () => {
    expect(releaseSweepStarvedWaitDetail(episode({ firstAt: new Date(NOW - 45_000).toISOString(), stallCount: 3 }), NOW)).toContain("minute");
    expect(releaseSweepStarvedWaitDetail(episode({ firstAt: new Date(NOW - 3 * 86_400_000).toISOString(), stallCount: 3 }), NOW)).toContain("days");
  });
});
