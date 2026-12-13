import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, TaskQueueBoost, WorkflowIr } from "@fusion/core";
import {
  compareTasksByAgeAndId,
  resolveAttentionTier,
  sortTasksForDisplayColumn,
  sortTasksByQueueOrder,
} from "@fusion/core";
import { TriageProcessor } from "../triage.js";

/*
FNXC:TaskQueueOrder 2026-12-13-05:30 (RUFU-1042):
Planning discovery used to sort its eligible set with a private comparator — raw `createdAt`
ascending, numeric-id tiebreak — while execution admission ranked the same cards through
`compareAdmissionCandidates` -> `compareTasksByQueueOrder`. Core's invariant is ONE queue, ONE
comparator, and a lane that grew a second one is a bug; this suite pins the substitution on the REAL
`discoverReadyPlanningTasks`, never on a mock of it.

What the cases assert, and why each shape exists:
  (a) a Boost leads even when the boosted card is the NEWEST, so the fix cannot pass by merely
      re-sorting by age;
  (b) a boost whose column stay has ended is inert — the scoping `resolveEffectiveQueueBoost`
      applies is inherited by this lane, not reinvented;
  (c) with no boost anywhere the returned order is byte-identical to the pre-change order, which is
      the "no admission decision flips" claim in code;
  (d) equal arrival timestamps break by NUMERIC task id, not lexicographically;
  (e) both planning lanes are covered — the `todo` hold lane (including a `needs-replan` card, whose
      branch admits it without reading PROMPT.md) and the intake branch;
  (f) degenerate sets stay degenerate: one candidate returns one, empty returns empty, and a
      boosted-but-ineligible card never enters the list — a boost grants eligibility to nothing;
  (g) the differential against the presentation ladder: where a display tier and the queue order
      DISAGREE and both cards stay eligible, planning returns the QUEUE order and the test asserts
      its own premise (the tiers differ, and the returned order is not the display order). A status
      signal is deliberately not used for the tier: `failed` and `awaiting-approval` are refused by
      the eligibility screen, so such a scenario would never run.

The engine guard (attention-order-is-not-an-engine-input.test.ts) skips `__tests__`, so importing
the ladder HERE is the sanctioned way to assert the boundary; engine production code may not name it.
*/

const WF = "wf-queue-order";

/** A merged planning IR: `todo` carries BOTH intake and hold, exactly like the post-U11 default. */
function discoveryIr(): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    nodes: [],
    edges: [],
    columns: [
      { id: "todo", name: "Planning", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", name: "In progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

function card(id: string, createdAt: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    description: "seed",
    column: "todo",
    status: null,
    paused: false,
    userPaused: false,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt,
    updatedAt: createdAt,
    columnMovedAt: createdAt,
    ...overrides,
  } as Task;
}

/**
 * A boost scoped to the card's CURRENT stay, so `resolveEffectiveQueueBoost` accepts it: `column`
 * and `columnEntryAt` (which `resolveTaskColumnEntryAt` derives from `columnMovedAt ?? createdAt`)
 * must both match the row.
 */
function effectiveBoost(cardStay: string, sequence: string): TaskQueueBoost {
  return {
    sequence,
    workflowId: WF,
    column: "todo",
    columnEntryAt: cardStay,
    requestId: `req-${sequence}`,
  };
}

/** The store the discovery loop needs: workflow selection + definition, nothing else is consulted. */
function discoveryStore(): TaskStore {
  const selection = { workflowId: WF, stepIds: [] as string[] };
  const store = {
    on: vi.fn(),
    off: vi.fn(),
    getTask: vi.fn(async () => undefined),
    listTasks: vi.fn(async () => []),
    getSettings: vi.fn().mockResolvedValue({}),
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir: discoveryIr() })),
    logEntry: vi.fn(),
  } as unknown as TaskStore;
  return store;
}

/**
 * Drive the REAL discovery method over a candidate set. `/test/project` has no `.fusion/tasks`
 * tree, so the todo branch's PROMPT.md read is ENOENT and every non-`needs-replan` card is
 * admitted as unplanned — the same harness `triage-discovery-selection-prefill.test.ts` uses.
 */
async function discover(cards: Task[]): Promise<Task[]> {
  const processor = new TriageProcessor(discoveryStore(), "/test/project");
  return (processor as unknown as {
    discoverReadyPlanningTasks: (t: Task[], now: number) => Promise<Task[]>;
  }).discoverReadyPlanningTasks(cards, Date.parse("2026-12-13T00:00:00.000Z"));
}

const ids = (tasks: Task[]): string[] => tasks.map((t) => t.id);

describe("planning discovery returns the shared queue order (RUFU-1042)", () => {
  it("(a) leads with the boosted card even when it is the newest of the set", async () => {
    const old = card("FN-1", "2026-12-01T00:00:00.000Z");
    const middle = card("FN-2", "2026-12-02T00:00:00.000Z");
    const newest = card("FN-3", "2026-12-03T00:00:00.000Z", {
      queueBoost: effectiveBoost("2026-12-03T00:00:00.000Z", "7"),
    });

    const found = await discover([old, middle, newest]);

    expect(ids(found)[0]).toBe("FN-3");
    // The remaining two keep arrival order, so the assertion cannot pass on an age-only re-sort.
    expect(ids(found).slice(1)).toEqual(["FN-1", "FN-2"]);
  });

  it("(b) keeps a boost whose column stay has ended inert", async () => {
    const old = card("FN-1", "2026-12-01T00:00:00.000Z");
    const wrongColumn = card("FN-2", "2026-12-02T00:00:00.000Z", {
      queueBoost: { ...effectiveBoost("2026-12-02T00:00:00.000Z", "9"), column: "in-progress" },
    });
    const wrongEntry = card("FN-3", "2026-12-03T00:00:00.000Z", {
      // The card moved again after the boost was minted: the stay marker no longer matches.
      queueBoost: effectiveBoost("2026-12-01T00:00:00.000Z", "8"),
      columnMovedAt: "2026-12-03T00:00:00.000Z",
    });

    const found = await discover([wrongColumn, wrongEntry, old]);

    expect(ids(found)).toEqual(["FN-1", "FN-2", "FN-3"]);
  });

  it("(c) returns the pre-change order byte-for-byte when nothing is boosted", async () => {
    const cards = [
      card("FN-10", "2026-12-02T00:00:00.000Z"),
      card("FN-2", "2026-12-01T00:00:00.000Z"),
      card("FN-1", "2026-12-01T00:00:00.000Z"),
      card("FN-20", "2026-11-30T00:00:00.000Z"),
    ];

    const found = await discover(cards);

    // The shared comparator over the same rows is the claim; `compareTasksByAgeAndId` is its own
    // unboosted tail, which is exactly the order the removed private comparator produced.
    expect(ids(found)).toEqual(sortTasksByQueueOrder(cards).map((t) => t.id));
    expect(ids(found)).toEqual([...cards].sort(compareTasksByAgeAndId).map((t) => t.id));
    // Numeric-id tiebreak, then locale: FN-1 before FN-2, FN-2 before FN-10.
    expect(ids(found)).toEqual(["FN-20", "FN-1", "FN-2", "FN-10"]);
  });

  it("(d) breaks equal arrival timestamps by numeric task id", async () => {
    const found = await discover([
      card("FN-10", "2026-12-01T00:00:00.000Z"),
      card("FN-2", "2026-12-01T00:00:00.000Z"),
    ]);
    expect(ids(found)).toEqual(["FN-2", "FN-10"]);
  });

  it("(e) admits a needs-replan card in the hold lane and orders it by the same queue", async () => {
    // A `needs-replan` card is admitted by the hold branch WITHOUT reading PROMPT.md.
    const replan = card("FN-30", "2026-12-03T00:00:00.000Z", { status: "needs-replan" });
    const older = card("FN-31", "2026-12-01T00:00:00.000Z");
    const boostedReplan = card("FN-40", "2026-12-04T00:00:00.000Z", {
      status: "needs-replan",
      queueBoost: effectiveBoost("2026-12-04T00:00:00.000Z", "3"),
    });

    const plain = await discover([replan, older]);
    expect(ids(plain)).toEqual(["FN-31", "FN-30"]);

    const withBoost = await discover([replan, older, boostedReplan]);
    expect(ids(withBoost)[0]).toBe("FN-40");
  });

  it("(f) keeps degenerate sets degenerate and never lets a boost smuggle an ineligible card in", async () => {
    const single = card("FN-1", "2026-12-01T00:00:00.000Z", {
      queueBoost: effectiveBoost("2026-12-01T00:00:00.000Z", "1"),
    });
    expect(await discover([single])).toHaveLength(1);
    expect(await discover([])).toEqual([]);

    const paused = card("FN-2", "2026-12-02T00:00:00.000Z", {
      paused: true,
      queueBoost: effectiveBoost("2026-12-02T00:00:00.000Z", "5"),
    });
    const failed = card("FN-3", "2026-12-03T00:00:00.000Z", {
      status: "failed",
      queueBoost: effectiveBoost("2026-12-03T00:00:00.000Z", "6"),
    });
    const valid = card("FN-4", "2026-12-01T00:00:00.000Z");

    const found = await discover([paused, failed, valid]);
    expect(ids(found)).toEqual(["FN-4"]);
  });

  it("(g) does not adopt the presentation ladder when it disagrees with the queue order", async () => {
    /*
    The tier signal is a NON-EMPTY dependency (tier 5, `tierDependency` in task-attention.ts) on the
    NEWER card; the OLDER card is idle (tier 6). A dependency never refuses planning eligibility, so
    both cards run — unlike a status-based tier signal, which the eligibility screen would reject.
    */
    const older = card("FN-1", "2026-12-01T00:00:00.000Z");
    const newer = card("FN-2", "2026-12-02T00:00:00.000Z", { dependencies: ["FN-0001"] });

    const found = await discover([newer, older]);

    // (i) Queue order decides: the older card leads despite the worse display tier on the newer one.
    expect(ids(found)).toEqual(["FN-1", "FN-2"]);

    // (ii) The scenario proves its own premise: the tiers really differ, and the returned order is
    // NOT the order the display comparator would produce for the same rows. Without this the
    // differential above could pass vacuously on a fixture that never moved the tier.
    expect(resolveAttentionTier(newer)).toBeLessThan(resolveAttentionTier(older));
    const displayOrder = sortTasksForDisplayColumn([newer, older], "todo", {
      columnFlags: { intake: true, hold: true },
    }).map((t) => t.id);
    expect(displayOrder).toEqual(["FN-2", "FN-1"]);
    expect(ids(found)).not.toEqual(displayOrder);
  });
});