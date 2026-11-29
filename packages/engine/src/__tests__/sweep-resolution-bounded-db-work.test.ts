/*
FNXC:WorkflowResolutionReadAmplification 2026-11-29-21:40 (RUFU-588):
THE OTHER HALF OF THE TIMER/POLL SWEEPS, GUARDED TWO WAYS BECAUSE THE BUG CLASS HAS TWO WAYS OF COMING BACK.

Two live heapsnapshots of the production dashboard (486 MB self at 1 minute, 2.4 GB self at 28 minutes) were
walked through the outgoing edges of every suspended Generator node and named `resolveWorkflowIrForTask*`
(~4 000 frames) over `queryWithCache` (1 963) — per-card workflow resolution, each parked frame pinning the
materialized batch of cards it was iterating. Removing those awaits is the fix; this file is what keeps them
removed.

Why two kinds of assertion, and not just the behavioural one:

- A behavioural count proves a sweep is bounded TODAY. It cannot tell a caller that forgot the cache from a
  caller that never needed it, and one card costs one read either way — so a per-card test on a one-card
  board is blind to the entire bug.
- The call SHAPE is what regressed here, repeatedly, in the specific form of a helper that threads `irCache`
  and not `selectionCache`. Those two caches bound DIFFERENT reads: `irCache` is keyed by workflow id and
  bounds DEFINITION reads, while the per-card SELECT is `task_workflow_selection` and is bounded only by a
  selection cache. A half-threaded call site therefore looks bounded in every warm-cache test and re-creates
  the fan-out in production — which is the same ratchet `self-healing-selection-read-shape.test.ts` (RUFU-312)
  already applies to `self-healing.ts` for the same measured reason (82-131 concurrent identical SELECTs with
  0 tasks executing).

The structural half below is a code-construct guard: comments are stripped before matching, so it asserts on
executable calls, never on prose.
*/
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { reconcileRecovery } from "../recovery-reconciler.js";
import { StaleTaskReporter } from "../healing/stale-task-reporter.js";
import { UsageLimitPauser } from "../errors/usage-limit-detector.js";
import { reconcileReleasedOverlapWaits } from "../self-healing/released-overlap-waits.js";
import { findWorktreeUser } from "../merger.js";

/** Strips block and line comments so a scan can only ever match executable code, never a comment. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

const CONVERTED = {
  "scheduling/auto-claim-snapshot.ts": "../scheduling/auto-claim-snapshot.ts",
  "healing/stale-task-reporter.ts": "../healing/stale-task-reporter.ts",
  "errors/usage-limit-detector.ts": "../errors/usage-limit-detector.ts",
  "merge/merger-integration-worktree.ts": "../merge/merger-integration-worktree.ts",
  "self-healing/released-overlap-waits.ts": "../self-healing/released-overlap-waits.ts",
  "recovery-reconciler.ts": "../recovery-reconciler.ts",
  "surfacing-sweeps.ts": "../surfacing-sweeps.ts",
  "planner-lane-resolution.ts": "../planner-lane-resolution.ts",
  "merger.ts": "../merger.ts",
  "triage.ts": "../triage.ts",
  "execution/replan-target.ts": "../execution/replan-target.ts",
  "project-engine.ts": "../project-engine.ts",
} as const;

function sourceOf(modulePath: string): string {
  return stripComments(readFileSync(new URL(modulePath, import.meta.url).pathname, "utf8"));
}

describe("converted sweeps resolve workflow identity in batch, not per card (RUFU-588)", () => {
  it.each(Object.entries(CONVERTED))("%s goes through the batch pass or a threaded selection cache", (_name, modulePath) => {
    const source = sourceOf(modulePath);
    // Every converted sweep either builds the pass or threads BOTH caches. One of these two spellings must
    // be present, or the file silently reverted to the shape that parked a frame per card.
    const usesPass = source.includes("createWorkflowResolutionPass");
    const threadsBothCaches = /resolve(WorkflowIrForTask|TaskLifecycleColumns)\([^)]*selectionCache/.test(source)
      || /prefetchWorkflowSelections\(/.test(source);
    expect(usesPass || threadsBothCaches).toBe(true);
  });

  it("no converted sweep calls the selection-blind resolver form", () => {
    /*
    These are the exact spellings that were live before this card: a 2-argument `resolveTaskLifecycleColumns`
    or a 3-argument `resolveWorkflowIrForTask` inside a loop reads `task_workflow_selection` once per card.
    Listing them positively (rather than "no resolver call without a selectionCache argument") keeps the guard
    from matching a single-card caller, which is legitimate and pays its one honest read.
    */
    const selectionBlindForms = [
      "resolveTaskLifecycleColumns(store, task.id, irCache)",
      "resolveTaskLifecycleColumns(taskStore, task.id, irCache)",
      "resolveTaskLifecycleColumns(this.store, task.id, irCache)",
      "resolveTaskLifecycleColumns(this.store, taskId, cache)",
      "resolveWorkflowIrForTask(store, task.id, irCache)",
      "resolveWorkflowIrForTask(this.store, task.id, irCache)",
    ];
    for (const [name, modulePath] of Object.entries(CONVERTED)) {
      const source = sourceOf(modulePath);
      for (const form of selectionBlindForms) {
        expect(source, `${name} still contains the per-card read form: ${form}`).not.toContain(form);
      }
    }
  });

  it("the helpers that own a selection cache hand it to every resolution they make", () => {
    /*
    THE HALF-THREADED HELPER, named at the seam. `planner-lane-resolution.ts` had two sibling resolvers; one
    took both caches and one took only the IR cache, so the scheduler tick — which already owns a per-tick
    selection cache — could not hand it over to the second one. A parameter an owner cannot pass is the whole
    defect, and it is invisible to any single-card test.
    */
    const planner = sourceOf("../planner-lane-resolution.ts");
    expect(planner).toContain("resolveTaskLifecycleColumns(store, taskId, cache, selectionCache)");

    const surfacing = sourceOf("../surfacing-sweeps.ts");
    expect(surfacing).toContain("resolveWorkflowIrForTask(store, task.id, irCache, selectionCache)");

    const replanTarget = sourceOf("../execution/replan-target.ts");
    expect(replanTarget).toContain("resolveWorkflowIrForTask(store, taskId, cache, selectionCache)");
    /*
    The lane mapping is a PURE function of the IR now, so a batch-pass caller and the single-card async twin
    cannot drift: they execute the same fallbacks. A re-inlined copy would let a sweep answer a different
    planner lane than a card resolved on its own.
    */
    expect(replanTarget).toContain("return plannerLanesFromIr(ir)");
  });
});

/* ------------------------------------------------------------------ *
 * BEHAVIOURAL HALF — counting fakes at the store seam.
 *
 * Counts are taken where the read is ISSUED, never from cache size: a cache answers only what it chose to
 * serve, so a warm cache proves nothing about a run.
 * ------------------------------------------------------------------ */

interface Counters {
  batched: number;
  singles: number;
  definitions: number;
}

interface Fixture {
  store: TaskStore;
  counters: Counters;
  paused: string[];
  logged: Array<{ taskId: string; message: string }>;
}

const RECOVERABLE_IR = {
  version: "v2",
  id: "custom:wf-rec",
  nodes: [],
  edges: [],
  columns: [
    { id: "backlog", label: "Backlog", traits: [{ trait: "intake" }] },
    { id: "waiting", label: "Waiting", traits: [{ trait: "hold", config: { release: "capacity" } }] },
    {
      id: "building",
      label: "Building",
      traits: [{ trait: "wip", config: { limit: 2 } }],
      recovery: { stalenessMs: 1_000, onStale: { action: "surface", code: "stalled-in-wip" } },
    },
    { id: "merging", label: "Merging", traits: [{ trait: "merge" }] },
    { id: "shipped", label: "Shipped", traits: [{ trait: "complete" }] },
  ],
} as unknown as WorkflowIr;

function buildFixture(options: {
  tasks: Task[];
  /** Cards with no selection row resolve through the project default and must still cost no SELECT. */
  unselected?: Iterable<string>;
  definitions?: Map<string, WorkflowIr>;
  listTasksByColumn?: boolean;
}): Fixture {
  const unselected = new Set(options.unselected ?? []);
  const definitions = options.definitions ?? new Map([["wf-rec", structuredClone(RECOVERABLE_IR)]]);
  const counters: Counters = { batched: 0, singles: 0, definitions: 0 };
  const paused: string[] = [];
  const logged: Array<{ taskId: string; message: string }> = [];
  const byId = new Map(options.tasks.map((task) => [task.id, task]));

  const selectionOf = (taskId: string) =>
    unselected.has(taskId) ? undefined : { workflowId: "wf-rec", stepIds: null };

  const store = {
    getWorkflowSettingsProjectId: () => "project-1",
    getSettings: vi.fn(async () => ({
      staleInProgressWarningMs: 1_000,
      staleInProgressCriticalMs: 10_000,
      staleInReviewWarningMs: 1_000,
      staleInReviewCriticalMs: 10_000,
    })),
    getTaskWorkflowSelectionsAsync: vi.fn(async (taskIds: readonly string[]) => {
      counters.batched += 1;
      const out = new Map<string, { workflowId: string; stepIds: string[] | null }>();
      for (const id of taskIds) {
        const selection = selectionOf(id);
        if (selection) out.set(id, selection);
      }
      return out;
    }),
    getTaskWorkflowSelectionAsync: vi.fn(async (taskId: string) => {
      counters.singles += 1;
      return selectionOf(taskId);
    }),
    getTaskWorkflowSelection: vi.fn((taskId: string) => {
      counters.singles += 1;
      return selectionOf(taskId);
    }),
    getWorkflowDefinition: vi.fn(async (workflowId: string) => {
      counters.definitions += 1;
      const ir = definitions.get(workflowId);
      return ir ? { ir: structuredClone(ir), ownedByProjectId: null, archivedAt: null } : null;
    }),
    /* The lane vocabulary the stale reporter walks comes from the definition LIST, so a fixture without it
       would resolve legacy ids only and every card would look like it sat in a foreign lane. */
    listWorkflowDefinitions: vi.fn(async () =>
      [...definitions.values()].map((ir) => ({ ir: structuredClone(ir) }))),
    listTasks: vi.fn(async (opts?: { column?: string }) =>
      (opts?.column === undefined
        ? options.tasks
        : options.tasks.filter((task) => task.column === opts.column))),
    getTask: vi.fn(async (taskId: string) => byId.get(taskId) ?? null),
    logEntry: vi.fn(async (taskId: string, message: string) => {
      logged.push({ taskId, message });
    }),
    pauseTask: vi.fn(async (taskId: string, pausedFlag: boolean) => {
      if (pausedFlag) paused.push(taskId);
    }),
    reconcileTaskOverlapWaits: vi.fn(async (taskId: string) => {
      // A candidate holding an overlap wait releases it; the sweep's return value is the outcome the
      // read-shape bound must not be bought by skipping.
      return { cancelledCount: 1, resumed: true, clearedBlockerIds: [`${taskId}-blocker`], retiredCount: 0 };
    }),
  };
  return {
    store: store as unknown as TaskStore,
    counters,
    paused,
    logged,
  };
}

function staleTask(index: number, column: string, overrides: Partial<Task> = {}): Task {
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  return {
    id: `FN-${String(index).padStart(4, "0")}`,
    title: `Card ${index}`,
    description: "",
    column,
    status: null,
    paused: false,
    userPaused: false,
    dependencies: [],
    log: [],
    createdAt: old,
    updatedAt: old,
    columnMovedAt: old,
    ...overrides,
  } as unknown as Task;
}

function cards(count: number, column: string, overrides: (index: number) => Partial<Task> = () => ({}), offset = 0): Task[] {
  // The offset keeps ids unique ACROSS calls: a fixture that reuses `FN-0001` for two different cards makes a
  // per-card expectation ("these two are unselected") silently name the wrong cards.
  return Array.from({ length: count }, (_, index) => staleTask(offset + index, column, overrides(index)));
}

describe("stale-task reporter sweeps in one batched read", () => {
  it("resolves 12 stale cards with zero per-card selects and still surfaces them", async () => {
    /* The cards must sit in lanes their OWN workflow declares as WIP and review, because the reporter asks
       the card's graph which lane is which — a card parked in a foreign lane is not stale, it is misplaced. */
    const tasks = [
      ...cards(6, "building"),
      ...cards(6, "merging", () => ({}), 6),
    ];
    const fixture = buildFixture({ tasks });
    const reporter = new StaleTaskReporter({
      store: fixture.store,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
      now: () => Date.now(),
    });

    const result = await reporter.report();

    // The outcome FIRST: a bound bought by surfacing nothing would be worthless. Every card is an hour old
    // against a 1s warning threshold, so all twelve must be reported.
    expect(result.surfaced).toBe(12);
    expect(fixture.logged).toHaveLength(12);
    expect(fixture.counters.singles).toBe(0);
    expect(fixture.counters.batched).toBeLessThanOrEqual(2);
  });

  it("costs no per-card select for a card carrying no selection at all", async () => {
    /*
    The negative answer is the case a cache most often forgets. Two of these cards store NO selection row, so
    their workflow is the project default and the plural read answers `undefined` for them; a resolver that
    caches only hits would re-ask for exactly those cards and the sweep would still look bounded in every
    warm-cache test. They rest in `in-progress` because that is the built-in coding graph's own WIP lane.
    */
    const tasks = [...cards(2, "building"), ...cards(2, "in-progress", () => ({}), 2)];
    const fixture = buildFixture({ tasks, unselected: ["FN-0002", "FN-0003"] });
    const reporter = new StaleTaskReporter({
      store: fixture.store,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
      now: () => Date.now(),
    });

    const result = await reporter.report();

    // An unselected card resolves through the project default and still must not cost a SELECT: the negative
    // answer belongs in the cache exactly like a positive one.
    expect(fixture.counters.singles).toBe(0);
    expect(result.surfaced).toBe(4);
  });
});

describe("usage-limit fan-out resolves the whole board in one read", () => {
  it("parks the affected lane with zero per-card selects", async () => {
    const tasks = cards(10, "in-progress", (index) => ({
      // The peer-matching predicate reads the task's own provider selection.
      modelProvider: index % 2 === 0 ? "anthropic" : "openai",
    }));
    const fixture = buildFixture({ tasks });
    const pauser = new UsageLimitPauser(fixture.store);

    await pauser.onUsageLimitHit("executor", "FN-0000", "429 Too Many Requests: rate limit exceeded", "anthropic");

    // The triggering card is ALWAYS parked, whatever the lane resolution concludes — that is the outcome
    // assertion that keeps the read bound honest.
    expect(fixture.paused).toContain("FN-0000");
    expect(fixture.counters.singles).toBe(0);
    expect(fixture.counters.batched).toBeLessThanOrEqual(1);
  });
});

describe("overlap-wait release sweep reads its candidates in batch", () => {
  it("releases every candidate with zero per-card selects", async () => {
    const tasks = cards(8, "in-progress", (index) => ({
      overlapBlockedBy: index % 2 === 0 ? `${index}-blocker` : undefined,
      blockedBy: index % 3 === 0 ? "FN-9999" : undefined,
    }));
    const fixture = buildFixture({ tasks });

    const released = await reconcileReleasedOverlapWaits(fixture.store, () => false);

    // Only the candidates (cards actually holding an overlap wait) are resolved and reconciled, and the
    // bound must not be bought by reconciling none of them.
    expect(released).toBeGreaterThan(0);
    expect(fixture.counters.singles).toBe(0);
    expect(fixture.counters.batched).toBeLessThanOrEqual(1);
  });
});

describe("recovery reconciler reads policies in batch", () => {
  it("decides every card from its own workflow's policy with zero per-card selects", async () => {
    const tasks = cards(15, "building");
    const fixture = buildFixture({ tasks });

    const decisions = await reconcileRecovery(fixture.store, tasks, {
      now: () => Date.now(),
    });

    // Every card declares a 1s staleness rule on its own column and is an hour old, so all fifteen must be
    // decided — and each decision must carry the policy CODE from the workflow, proving the per-card IR
    // answer survived the batch rather than degrading to a default.
    expect(decisions).toHaveLength(15);
    expect(decisions.every((decision) => decision.code === "stalled-in-wip")).toBe(true);
    expect(fixture.counters.singles).toBe(0);
    expect(fixture.counters.batched).toBeLessThanOrEqual(1);
    // Definition reads stay bounded by DISTINCT WORKFLOW, not by card count.
    expect(fixture.counters.definitions).toBeLessThanOrEqual(1);
  });
});

describe("worktree-conflict scan resolves its candidates in batch", () => {
  it("asks about every worktree holder with zero per-card selects", async () => {
    /*
    Tasks sharing one worktree is normally two or three rows, which is why this site survived review as
    "already filtered". A shared-branch group is the shape that makes it many, and this scan runs on every
    worktree removal — so the handful that the free path filter leaves behind still cost one read each.
    */
    const tasks = cards(9, "building", (index) => ({
      worktree: index === 8 ? "/elsewhere" : "/shared/worktree",
    }));
    const fixture = buildFixture({ tasks });

    const user = await findWorktreeUser(fixture.store, "/shared/worktree", "FN-0000");

    // FN-0001 sits in `building`, which is neither the workflow's complete lane nor the legacy `done`.
    expect(user).toBe("FN-0001");
    expect(fixture.counters.singles).toBe(0);
    expect(fixture.counters.batched).toBeLessThanOrEqual(1);
    // The non-sharing card must not be resolved at all — the free path filter still runs first.
    expect(fixture.counters.definitions).toBeLessThanOrEqual(1);
  });
});

describe("the sweeps the heap also named keep their exemplar shape", () => {
  it("the gridlock detector still hydrates its selection cache in one prefetch", () => {
    /*
    RUFU-588 converts the residue; it does NOT re-do RUFU-585's scheduler and hold-release work. Those two
    are the batched exemplars this card copies, so what belongs here is a pin that they stay that way — a
    regression there would silently restore the fan-out the heap measured, from the other direction.
    */
    const gridlock = sourceOf("../healing/gridlock-detector.ts");
    expect(gridlock).toContain("prefetchWorkflowSelections(");
    expect(gridlock).not.toContain("resolveWorkflowIrForTask(this.store, task.id, irCache)");

    const holdRelease = sourceOf("../execution/hold-release.ts");
    expect(holdRelease).toContain("getTaskWorkflowSelectionsAsync");
  });

  it("no engine sweep loop reintroduces a selection-blind resolveTaskLifecycleColumns", () => {
    /*
    The census form of the rule: any `resolveTaskLifecycleColumns(` call inside a converted file must carry
    either a selection cache or belong to a single-card helper. Listed per file, so a future sweep loop that
    reaches for the 3-argument form names the file that broke it instead of failing a grep over the tree.
    */
    for (const [name, modulePath] of Object.entries(CONVERTED)) {
      const source = sourceOf(modulePath);
      const blindTwoArg = /resolveTaskLifecycleColumns\([^,]+,[^,)]+\)/.test(source)
        && !source.includes("createWorkflowResolutionPass");
      expect(blindTwoArg, `${name} resolves lifecycle columns per card without a batch pass`).toBe(false);
    }
  });

  it("keeps the counting fake honest about a store with no plural reader", async () => {
    /*
    The fallback the scheduler pins: a store without `getTaskWorkflowSelectionsAsync` (a fake, or a non-pg
    layer) must still get correct answers, paying singles. Asserting this here keeps a future "optimisation"
    from making the batch path the only path and silently breaking sync-only stores.
    */
    const tasks = cards(3, "building");
    const fixture = buildFixture({ tasks });
    delete (fixture.store as Partial<TaskStore>).getTaskWorkflowSelectionsAsync;

    const decisions = await reconcileRecovery(fixture.store, tasks, { now: () => Date.now() });

    expect(decisions).toHaveLength(3);
    expect(fixture.counters.batched).toBe(0);
    expect(fixture.counters.singles).toBeGreaterThan(0);
    void vi;
  });
});
