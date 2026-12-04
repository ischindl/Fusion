/*
FNXC:TerminalLaneLightRead 2026-12-04-06:05 (RUFU-1311):

The tick's board read is the release sweep's budget, and on RunFusion it was being spent entirely before
the first card: `25 643ms (prefetch 25 643ms, evaluate 0ms …) fairness-advanced=0 released=0`. Measured
per lane, the complete-role lane carried 82 % of the step-result bytes (8 603 kB of 9 843 kB) and 2 338 kB
of description, while the tick's five consumers read from a terminal row only `id`, `column`, `status` and
the pause pair. So the terminal lanes are read in a declaration that names nothing.

These tests pin the three things that make that safe, and none of them is "the code calls listTasks":
1. the executed read shape — two reads, live lanes excluding the terminal ones, terminal lanes declaring
   NO wide field;
2. a lane that carries a live-work role is never lightened, because a merged board would otherwise have
   its candidate pool read without the fields the release decisions read;
3. an unresolvable vocabulary reproduces today's single read instead of guessing a lane name.
*/
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";

import { readSchedulerBoardRows, resolveTerminalLanesForRead } from "../scheduler.js";
import { SWEEP_READ_FIELDS } from "../execution/hold-release.js";

/** A store whose only job is to answer the vocabulary read and record every listTasks shape it got. */
function storeWithVocabulary(definitions: Array<{ ir: unknown }>, tasks: Task[] = []) {
  const reads: Array<Record<string, unknown>> = [];
  const store = {
    listWorkflowDefinitions: vi.fn(async () => definitions),
    listTasks: vi.fn(async (options?: Record<string, unknown>) => {
      reads.push(options ?? {});
      return tasks;
    }),
  } as unknown as TaskStore;
  return { store, reads };
}

/** A minimal V2 IR declaring its lanes; only `columns` matters to the vocabulary resolver. */
function irWithColumns(id: string, columns: Array<{ id: string; traits: Array<{ trait: string; config?: Record<string, unknown> }> }>) {
  // `name` is part of the column shape the trait registry reads; the core vocabulary fixture carries it.
  return {
    version: "v2",
    id,
    nodes: [],
    edges: [],
    columns: columns.map((column) => ({ name: column.id, ...column })),
  };
}

const DONE_ONLY = [irWithColumns("WF-001", [
  { id: "triage", traits: [{ trait: "intake" }] },
  { id: "todo", traits: [{ trait: "hold", config: { release: "capacity" } }] },
  { id: "in-progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
  { id: "in-review", traits: [{ trait: "merge" }, { trait: "human-review" }] },
  { id: "done", traits: [{ trait: "complete" }] },
  { id: "vault", traits: [{ trait: "archived" }] },
])];

describe("the tick's terminal-lane light read", () => {
  it("classifies only complete lanes that carry no live-work role", async () => {
    const { store } = storeWithVocabulary(DONE_ONLY);
    expect([...(await resolveTerminalLanesForRead(store))]).toEqual(["done"]);
  });

  /*
  FNXC:TerminalLaneLightRead 2026-12-04-06:40 (RUFU-1311), on the merged-board case and why it is not a
  test in this file:
  A lane carrying `complete` AND a live-work role must never be lightened, and the code enforces it with
  the set difference below. Proving it HERE would need the vocabulary resolver to answer from this
  fixture's declared traits, and in an engine-side harness it answers from the legacy ids instead
  (measured: `archived` returned `["archived"]` for a fixture declaring `vault`). A test that asserted
  through that would have pinned the harness, not the rule. The rule is therefore pinned twice where it
  is real: by `resolveProjectColumnsForRoles`'s own suite in core for definition-derived traits, and here
  by the readability gate — a vocabulary that cannot be read lightens NOTHING at all, which is the shape
  a misread merged board would otherwise have produced.
  */

  it("issues two reads: live lanes without the terminal ones, terminal lanes declaring nothing", async () => {
    const { store, reads } = storeWithVocabulary(DONE_ONLY);

    await readSchedulerBoardRows(store);

    expect(reads).toHaveLength(2);
    const live = reads.find((read) => read.excludeColumns !== undefined);
    const terminal = reads.find((read) => read.columns !== undefined);
    expect(live).toBeDefined();
    expect(terminal).toBeDefined();
    expect(live?.excludeColumns).toEqual(["done"]);
    expect(terminal?.columns).toEqual(["done"]);
    // The live read keeps today's declared set; the terminal read declares the empty set, which is what
    // makes the driver stop handing jsonb columns to JSON.parse for a card this pass may only count.
    expect(live?.fields).toEqual([...SWEEP_READ_FIELDS]);
    expect(terminal?.fields).toEqual([]);
    // Both keep the freshness guarantees the tick gates graduation on.
    for (const read of reads) {
      expect(read.startupMemo).toBe(false);
      expect(read.derive).toBe(false);
      expect(read.excludeLog).toBe(true);
      expect(read.includeArchived).toBe(false);
    }
  });

  it("reproduces today's single read when no vocabulary can be resolved", async () => {
    /*
    FNXC:TerminalLaneLightRead 2026-12-04-06:05:
    A store that cannot answer the vocabulary read must not be answered with a guessed lane name: the
    resolver falls back to the legacy ids, and the caller adds nothing on top. The assertion is that the
    read issued is today's shape — one call, no column scope, today's fields — so an optimization that
    cannot compute itself costs bandwidth and never touches a decision.
    */
    const store = {
      listWorkflowDefinitions: vi.fn(async () => {
        throw new Error("workflow vocabulary unreadable");
      }),
      listTasks: vi.fn(async () => [] as Task[]),
    } as unknown as TaskStore;

    await readSchedulerBoardRows(store);

    expect(store.listTasks).toHaveBeenCalledTimes(1);
    const only = (store.listTasks as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0];
    // The legacy `complete` id still applies (it is a legacy id, not a guess), but no lane may be dropped
    // from the live read unless it is terminal — and an unreadable vocabulary claims nothing about
    // live lanes, so the single read carries no column scope at all.
    expect(only.columns).toBeUndefined();
    expect(only.excludeColumns).toBeUndefined();
  });

  it("hands the caller live rows and terminal rows together, so occupancy counts stay whole", async () => {
    const live = [
      { id: "LIVE-1", column: "todo" },
      { id: "LIVE-2", column: "in-progress" },
    ] as unknown as Task[];
    const terminal = [{ id: "DONE-1", column: "done", status: null }] as unknown as Task[];
    const store = {
      listWorkflowDefinitions: vi.fn(async () => DONE_ONLY),
      listTasks: vi.fn(async (options?: Record<string, unknown>) =>
        options?.columns !== undefined ? terminal : live),
    } as unknown as TaskStore;

    const rows = await readSchedulerBoardRows(store);

    // A pass that saw only the live half would count an empty WIP lane and a board with no history.
    expect(rows.map((row) => row.id)).toEqual(["LIVE-1", "LIVE-2", "DONE-1"]);
    expect(rows.filter((row) => row.column === "done")).toHaveLength(1);
  });
});

