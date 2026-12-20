/*
FNXC:StallFactsToolRead 2026-12-18-09:25 (RUFU-1205):
The projection-only contract for `fn_task_stall_facts`, asserted against the ORIGINAL symptom: a card
carrying live withheld-admission episodes must answer which gate holds it, how long, and with which
measurements, while a card with no episode answers `no-episode` rather than a zero duration. Every
episode in these fixtures is a structurally valid payload for the core readers (`readWipAdmissionStallEpisode`
and siblings validate codes, stamps, and counts), so a fixture that renders proves the reader accepted it
and a fixture that degrades proves the fail-closed path.
*/
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { createTaskStallFactsTool, createTaskShowTool } from "../agent-tools.js";

/*
FNXC:StallFactsToolRead 2026-12-18-09:40 (RUFU-1205):
The capacity and delivery seams are module imports inside agent-tools.ts, so the tests inject them with
vi.mock over a hoisted state object. Every mock counts its calls, which is how the cost bounds are
asserted: board scope must perform zero pool reads and zero git spawns, and the capacity section must
sample exactly one pool per call.
*/
const seams = vi.hoisted(() => ({
  capacityFacts: null as Record<string, unknown> | null,
  capacityThrows: false,
  presence: "present" as "present" | "absent" | "unknown",
  aheadQueue: [] as Array<number | null>,
  unmerged: null as number | null,
  laneLegs: { refused: false, legs: [] } as { refused: boolean; legs: Array<Record<string, unknown>>; code?: string; repository?: string },
  counts: { capacity: 0, git: 0, laneLegs: 0, listTasks: 0, getTask: 0 },
}));

vi.mock("../workflows/capacity-gate-facts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../workflows/capacity-gate-facts.js")>();
  return {
    ...actual,
    safeComputeDeferralCapacityGateFacts: vi.fn(async () => {
      seams.counts.capacity += 1;
      if (seams.capacityThrows) throw new Error("hostile facts provider");
      return seams.capacityFacts as never;
    }),
  };
});

vi.mock("../worktree/worktree-backend.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worktree/worktree-backend.js")>();
  return {
    ...actual,
    measureAheadCommitCount: vi.fn(async () => {
      seams.counts.git += 1;
      return seams.aheadQueue.length > 0 ? seams.aheadQueue.shift()! : null;
    }),
  };
});

vi.mock("../merge/branch-presence-probe.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../merge/branch-presence-probe.js")>();
  return {
    ...actual,
    probeBranchPresence: vi.fn(async () => {
      seams.counts.git += 1;
      return seams.presence;
    }),
  };
});

vi.mock("../notification/vanished-task-detection.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../notification/vanished-task-detection.js")>();
  return {
    ...actual,
    createUnmergedCommitProbe: vi.fn(() => {
      seams.counts.git += 1;
      return vi.fn(async () => seams.unmerged);
    }),
  };
});

vi.mock("../worktree/lane-legs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worktree/lane-legs.js")>();
  return {
    ...actual,
    assessLaneLegs: vi.fn(async () => {
      seams.counts.laneLegs += 1;
      return seams.laneLegs as never;
    }),
  };
});

vi.mock("../merge/integration-branch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../merge/integration-branch.js")>();
  return {
    ...actual,
    resolveIntegrationBranchSync: vi.fn(() => "main"),
  };
});

function resetSeams(): void {
  seams.capacityFacts = null;
  seams.capacityThrows = false;
  seams.presence = "present";
  seams.aheadQueue = [];
  seams.unmerged = null;
  seams.laneLegs = { refused: false, legs: [] };
  seams.counts = { capacity: 0, git: 0, laneLegs: 0, listTasks: 0, getTask: 0 };
}

const TWO_DAYS_MS = 48 * 60 * 60 * 1000;
const FIFTEEN_MIN_MS = 15 * 60 * 1000;

function iso(msAgo: number, now = Date.now()): string {
  return new Date(now - msAgo).toISOString();
}

function taskFixture(overrides: Partial<Task> & Pick<Task, "id">): Task {
  return {
    id: overrides.id,
    title: overrides.title,
    description: overrides.description ?? `Description for ${overrides.id}`,
    column: overrides.column ?? "todo",
    dependencies: overrides.dependencies ?? [],
    steps: overrides.steps ?? [],
    currentStep: overrides.currentStep ?? 0,
    ...overrides,
  } as Task;
}

function createStore(overrides: Partial<TaskStore> = {}): TaskStore {
  return {
    listTasks: vi.fn(async () => []),
    searchTasks: vi.fn(async () => []),
    getTask: vi.fn(async (id: string) => taskFixture({ id })),
    getSettings: vi.fn(async () => ({})),
    on: vi.fn(),
    off: vi.fn(),
    ...overrides,
  } as unknown as TaskStore;
}

type ToolResult = Awaited<ReturnType<ReturnType<typeof createTaskStallFactsTool>["execute"]>>;

function textOf(result: ToolResult): string {
  expect(result.content).toHaveLength(1);
  const text = (result.content[0] as { text: string }).text;
  expect(text.trim().length).toBeGreaterThan(0);
  return text;
}

/** A structurally valid WIP-admission episode for the fixture store. */
function wipEpisode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: "column-capacity",
    signature: "capacity|todo->in-progress",
    nodeId: "hold-release-sweep",
    fromColumn: "todo",
    toColumn: "in-progress",
    firstAt: iso(TWO_DAYS_MS),
    lastAt: iso(FIFTEEN_MIN_MS),
    stallCount: 8,
    ...overrides,
  };
}

describe("fn_task_stall_facts admission projection", () => {
  it("renders the wait from the FIRST record of the episode, not the last record's age", async () => {
    const task = taskFixture({
      id: "FN-101",
      sourceMetadata: {
        wipAdmissionStall: wipEpisode({
          poolId: "WF-001",
          occupants: 4,
          limit: 4,
          heldBy: ["FN-010", "FN-011", "FN-012", "FN-013", "FN-014", "FN-015", "FN-016", "FN-017"],
          oldestHolderAgeMs: 3 * 60 * 60 * 1000,
        }),
      },
    });
    const store = createStore({ getTask: vi.fn(async () => task) });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { id: "FN-101" }));

    /* The elapsed claim comes from firstAt via wipAdmissionStallAgeMs: two days, never 15 minutes. */
    expect(text).toContain("waited=2 d 0 h");
    expect(text).not.toContain("waited=15 m");
    expect(text).toContain("Live withheld admission: kind=wip-admission code=column-capacity");
    /* The capacity-measured episode carries the pool it measured against. */
    expect(text).toContain("pool: WF-001 occupants=4 limit=4");
    /* The holder sample is capped at five ids. */
    expect(text).toContain("holders=FN-010, FN-011, FN-012, FN-013, FN-014");
    expect(text).not.toContain("FN-017");
    expect(text).toContain("stallCount=8");
    /* A held card with no stall code gets the vocabulary-gap sentence, never a silent 'no stall'. */
    expect(text).toContain("Vocabulary gap");
  });

  it("a gate-named refusal renders holders and NO pool counts, stating the gate owns them", async () => {
    const task = taskFixture({
      id: "FN-102",
      sourceMetadata: {
        wipAdmissionStall: wipEpisode({
          code: "move-rejected-or-no-slot",
          gate: "global-pause",
          heldBy: ["FN-020"],
        }),
      },
    });
    const store = createStore({ getTask: vi.fn(async () => task) });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { id: "FN-102" }));

    expect(text).toContain("refusal gate named (global-pause)");
    expect(text).toContain("holder set=FN-020");
    expect(text).toContain("the counts belong to the gate that refused, not to a capacity pool");
    /* No pool counts are reconstructed for a gate-named refusal. */
    expect(text).not.toContain("pool:");
    expect(text).not.toContain("occupants=");
  });

  it("a malformed episode degrades to no-episode exactly as the core reader decides", async () => {
    const store = createStore({
      getTask: vi.fn(async () => taskFixture({
        id: "FN-103",
        sourceMetadata: {
          /* An unknown code is no episode at all: the reader fail-closes on the vocabulary. */
          wipAdmissionStall: wipEpisode({ code: "not-a-real-code" }),
        },
      })),
    });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { id: "FN-103" }));
    expect(text).toContain("wip-admission episode: no-episode");
    expect(text).toContain("Live withheld admission: none");
  });

  it("a card with no episode answers no-episode, never a zero duration", async () => {
    const store = createStore({ getTask: vi.fn(async () => taskFixture({ id: "FN-104" })) });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { id: "FN-104" }));
    expect(text).toContain("wip-admission episode: no-episode");
    expect(text).toContain("hold-release-starvation episode: no-episode");
    expect(text).toContain("plan-admission episode: no-episode");
    expect(text).toContain("Live withheld admission: none");
    expect(text).toContain("Stall code: none");
    /* No fabricated elapsed: a zero duration is a claim the row never made. */
    expect(text).not.toMatch(/waited=0 m/);
  });

  it("a planning-admission hold is reported with the vocabulary gap, not 'no stall'", async () => {
    const task = taskFixture({
      id: "FN-105",
      sourceMetadata: {
        planAdmissionStall: {
          code: "plan-admission-throttled",
          firstAt: iso(TWO_DAYS_MS),
          lastAt: iso(FIFTEEN_MIN_MS),
          stallCount: 5,
        },
      },
    });
    const store = createStore({ getTask: vi.fn(async () => task) });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { id: "FN-105" }));
    expect(text).toContain("plan-admission episode: code=plan-admission-throttled");
    expect(text).toContain("Live withheld admission: kind=plan-admission");
    expect(text).toContain("Vocabulary gap");
  });

  it("omitted sections cost zero pool and git reads: one getTask, no listTasks", async () => {
    const listTasks = vi.fn(async () => []);
    const getTask = vi.fn(async () => taskFixture({
      id: "FN-106",
      sourceMetadata: { wipAdmissionStall: wipEpisode({ poolId: "WF-001", occupants: 4, limit: 4 }) },
    }));
    const store = createStore({ getTask, listTasks });
    const result = await createTaskStallFactsTool(store).execute("c1", { id: "FN-106" });
    const text = textOf(result);

    expect(getTask).toHaveBeenCalledTimes(1);
    expect(listTasks).not.toHaveBeenCalled();
    expect(text).not.toContain("Capacity sample");
    expect(text).not.toContain("Delivery and branch");
    expect(result.details).toMatchObject({ board: false, sections: ["admission", "gates"] });
  });

  it("renders the gates section through the merge authorities and the operator-closure park", async () => {
    const task = taskFixture({
      id: "FN-107",
      column: "in-review",
      workflowStepResults: [],
      externalBlock: {
        origin: "operator-closure",
        code: "OPERATOR_CLOSE_REQUIRED",
        message: "already delivered",
        source: "agent-declaration",
        blockedAt: iso(1000),
        resume: { column: "in-review", currentStep: 0 },
      },
      status: "blocked",
    });
    const store = createStore({ getTask: vi.fn(async () => task) });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { id: "FN-107" }));
    /* The fake store has no selection readers, so the honest answer is 'no identity', not 'no gates'. */
    expect(text).toContain("Gate resolution: not-workflow-aware");
    expect(text).toContain("required gates: no identity");
    expect(text).toContain("operator-closure park: operator-closure/OPERATOR_CLOSE_REQUIRED");
    expect(text).toMatch(/^merge blocker: /m);
  });

  it("fn_task_show still renders none of these facts (the symptom is verified against the surface the operator pointed at)", async () => {
    const task = taskFixture({
      id: "FN-108",
      sourceMetadata: {
        wipAdmissionStall: wipEpisode({ poolId: "WF-001", occupants: 4, limit: 4 }),
      },
    });
    const store = createStore({ getTask: vi.fn(async () => task) });
    const showText = textOf(await createTaskShowTool(store).execute("c1", { id: "FN-108" }));
    expect(showText).not.toContain("wip-admission episode");
    expect(showText).not.toContain("Live withheld admission");
    expect(showText).not.toContain("merge blocker");
    expect(showText).not.toContain("Vocabulary gap");
  });

  it("names the live-session absence in the disposition instead of omitting the fact", async () => {
    const store = createStore({ getTask: vi.fn(async () => taskFixture({ id: "FN-109" })) });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { id: "FN-109" }));
    /* The exact named-absence line: a constant, never a fabricated yes/no live-session value. */
    expect(text).toContain("live-session ownership: not consulted (engine liveness registry is outside this read's dependency set)");
  });

  it("renders the same live-session named absence when a live WIP-admission episode is present", async () => {
    const task = taskFixture({
      id: "FN-110",
      sourceMetadata: { wipAdmissionStall: wipEpisode({ poolId: "WF-001", occupants: 4, limit: 4 }) },
    });
    const store = createStore({ getTask: vi.fn(async () => task) });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { id: "FN-110" }));
    /* Disposition-level fact: independent of episode presence. */
    expect(text).toContain("Live withheld admission: kind=wip-admission code=column-capacity");
    expect(text).toContain("live-session ownership: not consulted (engine liveness registry is outside this read's dependency set)");
  });

  it("a missing id is a typed not-found, and a throwing store is the board being unavailable", async () => {
    const notFound = createStore({
      getTask: vi.fn(async () => {
        const error = new Error("Task FN-999 not found") as Error & { code?: string };
        throw error;
      }),
    });
    /* isTaskNotFoundError matches the store's typed not-found; a plain Error is an outage. */
    const outageText = textOf(await createTaskStallFactsTool(notFound).execute("c1", { id: "FN-999" }));
    expect(outageText).toContain("did not reach the task store");

    const store = createStore();
    const usage = textOf(await createTaskStallFactsTool(store).execute("c1", {}));
    expect(usage).toContain("Provide id");
  });
});

/*
FNXC:StallFactsToolRead 2026-12-18-09:40 (RUFU-1205):
Steps 3-5 coverage - the capacity sample (one pool, honest absence, bounded wrapper), the delivery
section (tri-state presence, per-branch delivery proof, lane-leg refusals, opt-in gating), the board
scope (one read, zero git/pool, capped), and the charset chokepoint.
*/
describe("fn_task_stall_facts capacity section", () => {
  it("samples exactly one pool and caps the holder list at five", async () => {
    resetSeams();
    seams.capacityFacts = {
      capacityGate: "columnWip",
      capacityUsed: 4,
      capacityLimit: 4,
      capacityHeldBy: ["FN-010", "FN-011", "FN-012", "FN-013", "FN-014", "FN-015", "FN-016"],
      capacityOldestHolderAgeMs: 3 * 60 * 60 * 1000,
      capacityComputeOutcome: "complete",
      capacityStoreOutcome: "ok",
      capacityAgentGateError: "none",
    };
    const task = taskFixture({
      id: "FN-201",
      sourceMetadata: { wipAdmissionStall: wipEpisode({ poolId: "WF-001", occupants: 4, limit: 4 }) },
    });
    const store = createStore({ getTask: vi.fn(async () => task) });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { id: "FN-201", sections: ["capacity"] }));
    expect(seams.counts.capacity).toBe(1);
    expect(text).toContain("Capacity sample (one pool, bounded): target=WF-001");
    expect(text).toContain("used: 4 limit: 4");
    expect(text).toContain("holders: FN-010, FN-011, FN-012, FN-013, FN-014");
    expect(text).not.toContain("FN-016");
    expect(text).toContain("oldestHolderAge: 3 h 0 m");
  });

  it("an absent holder list answers not consulted, never an empty pool", async () => {
    resetSeams();
    seams.capacityFacts = {
      capacityGate: "unknown",
      capacityUsed: null,
      capacityLimit: null,
      capacityHeldBy: undefined,
      capacityOldestHolderAgeMs: null,
      capacityComputeOutcome: "complete",
      capacityStoreOutcome: "not-required",
    };
    const store = createStore({ getTask: vi.fn(async () => taskFixture({ id: "FN-202" })) });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { id: "FN-202", sections: ["capacity"] }));
    expect(text).toContain("holders: not consulted");
    expect(text).not.toContain("the holder set is empty");
  });

  it("an empty holder list from a consulted pool is stated as consulted-and-empty", async () => {
    resetSeams();
    seams.capacityFacts = {
      capacityGate: "columnWip",
      capacityUsed: 0,
      capacityLimit: 4,
      capacityHeldBy: [],
      capacityOldestHolderAgeMs: null,
      capacityComputeOutcome: "complete",
      capacityStoreOutcome: "ok",
    };
    const store = createStore({ getTask: vi.fn(async () => taskFixture({ id: "FN-203" })) });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { id: "FN-203", sections: ["capacity"] }));
    expect(text).toContain("the pool was consulted and the holder set is empty");
  });

  it("a throwing facts provider yields the tool error shape and cannot reject the call", async () => {
    resetSeams();
    seams.capacityThrows = true;
    const store = createStore({ getTask: vi.fn(async () => taskFixture({ id: "FN-204" })) });
    const result = await createTaskStallFactsTool(store).execute("c1", { id: "FN-204", sections: ["capacity"] });
    /* The bounded wrapper's contract is never to rethrow; a mock that throws surfaces as the mapped
       store-error result, never as an unhandled rejection of the tool call. */
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("ERROR:");
  });
});

describe("fn_task_stall_facts delivery section", () => {
  function deliveryTask(overrides: Partial<Task> = {}): Task {
    return taskFixture({
      id: "FN-301",
      column: "in-review",
      branch: "fusion/FN-301",
      worktree: "/tmp/fn-test-worktree",
      ...overrides,
    });
  }

  it("refuses to probe the trunk when the card records no branch/worktree", async () => {
    resetSeams();
    const store = createStore({ getTask: vi.fn(async () => taskFixture({ id: "FN-302" })) });
    const text = textOf(await createTaskStallFactsTool(store, { rootDir: "/tmp/root" }).execute("c1", { id: "FN-302", sections: ["delivery"] }));
    expect(text).toContain("delivery: refused");
    expect(seams.counts.git).toBe(0);
  });

  it("answers not consulted when the lane has no project root", async () => {
    resetSeams();
    const store = createStore({ getTask: vi.fn(async () => deliveryTask()) });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { id: "FN-301", sections: ["delivery"] }));
    expect(text).toContain("delivery: not consulted (this lane has no project root)");
    expect(seams.counts.git).toBe(0);
  });

  it("renders absent, unknown, and present as three distinguishable answers, none of them zero", async () => {
    resetSeams();
    seams.presence = "absent";
    let store = createStore({ getTask: vi.fn(async () => deliveryTask()) });
    let text = textOf(await createTaskStallFactsTool(store, { rootDir: "/tmp/root" }).execute("c1", { id: "FN-301", sections: ["delivery"] }));
    expect(text).toContain("branch presence: absent");
    expect(text).not.toContain("ahead of");

    resetSeams();
    seams.presence = "unknown";
    store = createStore({ getTask: vi.fn(async () => deliveryTask()) });
    text = textOf(await createTaskStallFactsTool(store, { rootDir: "/tmp/root" }).execute("c1", { id: "FN-301", sections: ["delivery"] }));
    expect(text).toContain("branch presence: unknown");

    resetSeams();
    seams.presence = "present";
    seams.aheadQueue = [3, 1];
    seams.unmerged = 2;
    store = createStore({ getTask: vi.fn(async () => deliveryTask()) });
    text = textOf(await createTaskStallFactsTool(store, { rootDir: "/tmp/root" }).execute("c1", { id: "FN-301", sections: ["delivery"] }));
    expect(text).toContain("branch presence: present");
    expect(text).toContain("ahead of main: 3");
    expect(text).toContain("behind main: 1");
    expect(text).toContain("2 commit(s) not proven delivered");
  });

  it("an unprobed delivery count is unprobed, never zero; a zero is proven delivered", async () => {
    resetSeams();
    seams.presence = "present";
    seams.aheadQueue = [0, 0];
    seams.unmerged = null;
    let store = createStore({ getTask: vi.fn(async () => deliveryTask()) });
    let text = textOf(await createTaskStallFactsTool(store, { rootDir: "/tmp/root" }).execute("c1", { id: "FN-301", sections: ["delivery"] }));
    expect(text).toContain("unprobed");
    expect(text).not.toContain("proven delivered");

    resetSeams();
    seams.presence = "present";
    seams.aheadQueue = [0, 0];
    seams.unmerged = 0;
    store = createStore({ getTask: vi.fn(async () => deliveryTask()) });
    text = textOf(await createTaskStallFactsTool(store, { rootDir: "/tmp/root" }).execute("c1", { id: "FN-301", sections: ["delivery"] }));
    expect(text).toContain("0 - proven delivered");
  });

  it("a missing workspace leg directory reports the lane-leg refusal shape, not a clean measurement", async () => {
    resetSeams();
    seams.presence = "present";
    seams.aheadQueue = [0, 0];
    seams.unmerged = 0;
    seams.laneLegs = { refused: true, code: "lane-leg-missing", repository: "repo-a", legs: [] };
    const store = createStore({
      getTask: vi.fn(async () => deliveryTask({
        workspaceWorktrees: { "repo-a": { worktreePath: "/tmp/gone", baseBranch: "main" } },
      })),
    });
    const text = textOf(await createTaskStallFactsTool(store, { rootDir: "/tmp/root" }).execute("c1", { id: "FN-301", sections: ["delivery"] }));
    expect(text).toContain("repo-a");
    expect(text).toContain("no directory at its recorded path");
    expect(text).not.toContain("clean");
  });

  it("a leg one full trunk behind is reported as behind, and a singular card states no legs", async () => {
    resetSeams();
    seams.presence = "present";
    seams.aheadQueue = [0, 0];
    seams.unmerged = 0;
    seams.laneLegs = {
      refused: false,
      legs: [{ repository: "repo-a", classification: "behind-trunk", entryCount: 5, toplevel: "/tmp/leg", head: "abc123", lag: 42 }],
    };
    const store = createStore({
      getTask: vi.fn(async () => deliveryTask({
        workspaceWorktrees: { "repo-a": { worktreePath: "/tmp/leg", baseBranch: "main" } },
      })),
    });
    const text = textOf(await createTaskStallFactsTool(store, { rootDir: "/tmp/root" }).execute("c1", { id: "FN-301", sections: ["delivery"] }));
    expect(text).toContain("leg repo-a: classification=behind-trunk");
    expect(text).toContain("lag=42");

    resetSeams();
    seams.presence = "present";
    seams.aheadQueue = [0, 0];
    seams.unmerged = 0;
    const singularStore = createStore({ getTask: vi.fn(async () => deliveryTask()) });
    const singularText = textOf(await createTaskStallFactsTool(singularStore, { rootDir: "/tmp/root" }).execute("c1", { id: "FN-301", sections: ["delivery"] }));
    expect(singularText).toContain("workspace legs: none (singular card; 'no legs' is not 'materialized')");
  });

  it("a shared-branch-group member states group membership without claiming a per-member land", async () => {
    resetSeams();
    seams.presence = "present";
    seams.aheadQueue = [0, 0];
    seams.unmerged = 0;
    const store = createStore({
      getTask: vi.fn(async () => deliveryTask({
        branchContext: { assignmentMode: "shared", groupId: "grp-1" } as Task["branchContext"],
      })),
    });
    const text = textOf(await createTaskStallFactsTool(store, { rootDir: "/tmp/root" }).execute("c1", { id: "FN-301", sections: ["delivery"] }));
    expect(text).toContain("shared-branch-group member: group=grp-1");
    expect(text).toContain("no per-member land is claimed here");
  });
});

describe("fn_task_stall_facts board scope and payload hygiene", () => {
  it("board scope costs exactly one board read and zero git/pool calls, capped at 50 rows", async () => {
    resetSeams();
    const held = Array.from({ length: 60 }, (_, index) => {
      const row = taskFixture({
        id: `FN-4${String(index).padStart(2, "0")}`,
        title: `Held ${index}`,
        column: "todo",
      });
      /* Every row carries a live episode so the held filter has 60 candidates and the 50-row cap bites. */
      row.sourceMetadata = { wipAdmissionStall: wipEpisode({ poolId: "WF-001" }) };
      return row;
    });
    const listTasks = vi.fn(async () => {
      seams.counts.listTasks += 1;
      return held;
    });
    const getTask = vi.fn(async () => {
      seams.counts.getTask += 1;
      throw new Error("board scope must not read a single card");
    });
    const store = createStore({ listTasks, getTask });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { board: true }));
    expect(seams.counts.listTasks).toBe(1);
    expect(seams.counts.getTask).toBe(0);
    expect(seams.counts.git).toBe(0);
    expect(seams.counts.capacity).toBe(0);
    expect(text).toContain("Board stall summary (60 held of 60 active)");
    expect(text).toContain("10 more held card(s) truncated");
    expect(text).toContain("Board rows carry the hydrated stall code and the WIP-admission episode only");
  });

  it("a board with no held cards says so instead of answering an empty list silently", async () => {
    resetSeams();
    const store = createStore({ listTasks: vi.fn(async () => [taskFixture({ id: "FN-500", title: "Fine", column: "todo" })]) });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { board: true }));
    expect(text).toContain("No held cards carry a stall signal");
  });

  it("an empty-string overlapBlockedBy is not counted held nor rendered as a signal", async () => {
    resetSeams();
    /* The A3 symptom: the row's only overlap field is "" and nothing else marks it held. */
    const store = createStore({
      listTasks: vi.fn(async () => [taskFixture({ id: "FN-502", title: "Empty overlap", column: "todo", overlapBlockedBy: "" })]),
    });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { board: true }));
    expect(text).toContain("Board stall summary (0 held of 1 active):");
    expect(text).toContain("No held cards carry a stall signal on this board read.");
    expect(text).not.toContain("overlap=");
  });

  it("a non-empty overlapBlockedBy is still held and renders its overlap signal", async () => {
    resetSeams();
    const store = createStore({
      listTasks: vi.fn(async () => [taskFixture({ id: "FN-503", title: "Named overlap", column: "todo", overlapBlockedBy: "FN-999" })]),
    });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { board: true }));
    expect(text).toContain("Board stall summary (1 held of 1 active):");
    expect(text).toContain("overlap=FN-999");
  });

  it("an empty overlap plus a live WIP episode is held via the episode and renders no overlap signal", async () => {
    resetSeams();
    const row = taskFixture({ id: "FN-504", title: "Mixed", column: "todo", overlapBlockedBy: "" });
    row.sourceMetadata = { wipAdmissionStall: wipEpisode({ poolId: "WF-001" }) };
    const store = createStore({ listTasks: vi.fn(async () => [row]) });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { board: true }));
    expect(text).toContain("Board stall summary (1 held of 1 active):");
    const rowLine = text.split("\n").find((line) => line.includes("FN-504")) ?? "";
    expect(rowLine).toContain("admission=");
    expect(rowLine).not.toContain("overlap=");
  });

  it("the board closing note names live-session ownership as a single-card-only fact", async () => {
    resetSeams();
    const store = createStore({ listTasks: vi.fn(async () => [taskFixture({ id: "FN-501", title: "Fine", column: "todo" })]) });
    const text = textOf(await createTaskStallFactsTool(store).execute("c1", { board: true }));
    expect(text).toContain("live-session ownership");
    /* The pinned first sentence stays byte-identical. */
    expect(text).toContain("Board rows carry the hydrated stall code and the WIP-admission episode only");
    expect(text).toContain("live-session ownership need a single-card call with id.");
  });

  it("refuses a payload carrying a non-Latin letter by code point and never echoes the raw text", async () => {
    resetSeams();
    /* U+4E2D is a Han letter; the refusal must name U+4E2D and not repeat the character. */
    const store = createStore({
      getTask: vi.fn(async () => taskFixture({ id: "FN-601", title: " contaminated \u4E2D" })),
    });
    const result = await createTaskStallFactsTool(store).execute("c1", { id: "FN-601" });
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("U+4E2D");
    expect(text).not.toContain("\u4E2D");
  });
});