import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
/*
FNXC:HoldReleaseSingleBoardRead 2026-11-30-17:40 (RUFU-1207 Step 4 / AC4):
THE ADMISSION TICKET for collapsing the tick's board read into the sweep's.

AC4's first half is "remove or account for the duplicated board read". RUFU-1207 measured two reads of
the same ~1 000-row board per scheduler tick (984 rows in the tick's `slim` shape, then the same 984
again in `SWEEP_READ_FIELDS` inside `runHoldReleaseSweep`), and the second one was the measured 8.8-18.9 s
`prefetch` that left the pass printing `scanned=0, released=0` with its budget already spent. Collapsing
them means the TICK's shape has to become the SWEEP's declared shape, and the AC names the precondition
exactly: "before the change, audit every consumer of the tick's board rows and state which declarable
fields each reads; the change is admissible only if every field any consumer reads is in the declared
set."

So this file is not a performance test - it is the admissibility proof, run on the real `Scheduler` over
real PROMPT.md files rather than argued in a comment:
  1. the tick reads in the sweep's declared shape and NOT in `slim` (the collapse direction that keeps
     every row a release decision is computed from);
  2. the tick pays for the release-decision board read ONCE and the sweep pays for it zero times;
  3. the tick's non-sweep consumers still work on the narrower rows - proved behaviorally through
     `recoverIdleSemaphoreLeak`, the largest of them, whose persisted-agent-slot count is what the
     concurrency gate refuses on. A dropped field would surface as a card being released that should not
     be, not as a comment saying it is fine;
  4. a witness that the behavioural probe CAN fail, because an admissibility proof whose probe is inert
     proves nothing.
*/
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Settings, Task, TaskStore, WorkflowIr } from "@fusion/core";
import { buildBootstrapPrompt, PLAN_REVIEW_GROUP_ID } from "@fusion/core";
import { getPromptPath } from "../execution/spec-staleness.js";
import { Scheduler } from "../scheduler.js";
import { SWEEP_READ_FIELDS, resetHoldReleaseInstrumentation } from "../execution/hold-release.js";

const WF = "builtin:coding";
const PROJECT = "rufu-1207-read-shape";

/** hold (release:capacity) -> wip bounded by `maxConcurrent` -> complete; the production shape. */
const IR = {
  version: "v2",
  id: WF,
  nodes: [],
  edges: [],
  columns: [
    { id: "todo", name: "todo", traits: [{ trait: "hold", config: { release: "capacity" } }] },
    { id: "in-progress", name: "in-progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
    { id: "done", name: "done", traits: [{ trait: "complete" }] },
  ],
} as unknown as WorkflowIr;

const CREATED = "2026-01-01T00:00:00.000Z";
/** A planned card's spec: not a seed prompt, so the FN-245 gate lets it reach the capacity check. */
const PLANNED_PROMPT = "# Planned\n\n## Mission\nImplement the approved work.\n";

/**
 * A passing Plan Review row under every id the gate may be keyed by (the canonical step id and the
 * optional-group id), so a planned card reaches the capacity check rather than the plan-gate refusal.
 * The seed canary below still refuses, because FN-245 checks the PROMPT.md before the gate.
 */
const PASSING_PLAN_REVIEW = [
  { workflowStepId: "plan-review", workflowStepName: "Plan Review", status: "passed", source: "node", phase: "pre-merge" },
  { workflowStepId: PLAN_REVIEW_GROUP_ID, workflowStepName: "Plan Review", status: "passed", source: "node", phase: "pre-merge" },
] as unknown as Task["workflowStepResults"];

interface Seed {
  id: string;
  column: Task["column"];
  /** The card's PROMPT.md is the bootstrap seed text, so release must refuse it as unplanned. */
  seed?: boolean;
  agentSessionId?: string;
}

function task(seed: Seed, rootDir: string): Task {
  const description = `Description for ${seed.id}`;
  return {
    id: seed.id,
    title: `Card ${seed.id}`,
    description,
    project: "default",
    column: seed.column,
    status: null,
    priority: "none",
    steps: [],
    currentStep: 0,
    log: [],
    comments: [],
    attachments: [],
    summary: `Summary for ${seed.id}`,
    paused: false,
    userPaused: false,
    depends: [],
    dependencies: [],
    workflowStepResults: PASSING_PLAN_REVIEW,
    agentSessionId: seed.agentSessionId ?? null,
    rootDir,
    createdAt: CREATED,
    updatedAt: CREATED,
    columnMovedAt: CREATED,
  } as unknown as Task;
}

/**
 * Project a row the way core's DECLARED read does: fields outside `SWEEP_READ_FIELDS` are not selected,
 * so they are absent from the row, and `excludeLog` blanks the log. Every consumer below is therefore
 * genuinely reading narrower rows than it used to.
 */
function toDeclaredShape(row: Task): Task {
  const projected: Record<string, unknown> = { ...row, log: [] };
  for (const field of ["summary", "comments", "steeringComments", "attachments"] as const) {
    delete projected[field];
  }
  return projected as unknown as Task;
}

/** `slim` as core implements it today: the wide row survives, the log blanks, steps re-derive from PROMPT.md. */
function toSlimShape(row: Task): Task {
  return {
    ...row,
    log: [],
    steps: row.steps.length === 0 ? [{ title: "Preflight", status: "pending" }] : row.steps,
  } as unknown as Task;
}

const roots: string[] = [];

/**
 * A real `Scheduler` over a counting fake store and real per-task PROMPT.md files, so the FN-245
 * seed-prompt refusal - the one refusal in this lane that reads a DECLARED field (`description`) - is
 * reachable. `shape` decides how `listTasks` projects rows; `dropFields` builds the deliberately wrong
 * shape the witness needs.
 *
 * `dropFields` is NOT called `options`: the `listTasks` mock below takes a parameter of that name and
 * shadowing it makes the projection silently a no-op, which turns a witness into a permanent pass.
 */
async function harness(
  seeds: Seed[],
  shape: "declared" | "slim",
  params: { maxConcurrent?: number; dropFields?: readonly string[] } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "fusion-rufu-1207-read-shape-"));
  roots.push(root);
  const tasksDir = join(root, "tasks");
  const rows = seeds.map((seed) => task(seed, root));
  for (const seed of seeds) {
    await mkdir(join(tasksDir, seed.id), { recursive: true });
    const row = rows.find((item) => item.id === seed.id)!;
    await writeFile(
      getPromptPath(tasksDir, seed.id),
      seed.seed ? buildBootstrapPrompt(row.id, row.title, row.description) : PLANNED_PROMPT,
      "utf8",
    );
  }

  const byId = new Map(rows.map((row) => [row.id, row]));
  const project = shape === "declared" ? toDeclaredShape : toSlimShape;
  const drop = params.dropFields ?? [];
  const listTasks = vi.fn(async () =>
    rows.map((row) => {
      const projected = project(row);
      for (const field of drop) delete (projected as unknown as Record<string, unknown>)[field];
      return projected;
    }),
  );
  const getTask = vi.fn(async (id: string) => byId.get(id) ?? null);
  const settings = {
    maxConcurrent: params.maxConcurrent ?? 1,
    autoMerge: false,
    worktreeLimitEnabled: false,
    reviewOnlyOnPr: false,
    groupOverlappingFiles: false,
  } as unknown as Settings;

  const moveTask = vi.fn(async (id: string, column: Task["column"]) => {
    const row = byId.get(id)!;
    row.column = column;
    return row;
  });
  const updateTask = vi.fn(async (id: string, patch: Partial<Task>) => {
    const row = byId.get(id);
    if (row) Object.assign(row, patch);
    return row as Task;
  });

  const store = {
    listTasks,
    getTask,
    getSettings: vi.fn(async () => settings),
    updateSettings: vi.fn(async () => settings),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: WF, stepIds: [] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: WF, stepIds: [] })),
    getWorkflowDefinition: vi.fn(async () => ({ ir: IR })),
    getWorkflowSettingsProjectId: vi.fn(() => PROJECT),
    parseFileScopeFromPrompt: vi.fn(async () => []),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getMissionStore: vi.fn(() => ({ listMissions: async () => [] })),
    /*
    The scheduler consults this FN-245 gate before graduating a card, and it is the store's own
    prompt-on-disk check - which this fake also has, in the temp dir above. Returning `true` (allowed)
    here does not weaken the seed-prompt canary below: that refusal lives inside `runHoldReleaseSweep`,
    which re-reads PROMPT.md per candidate and is what actually holds SEED-1.
    */
    checkAndRecordUnplannedExecutionBlock: vi.fn(async () => true),
    updateTask,
    updateTaskAtomic: vi.fn(async (id: string, updater: (live: Task) => Partial<Task> | null) => {
      const row = byId.get(id);
      if (!row) throw new Error(`Task ${id} missing`);
      const patch = await updater(row);
      if (patch) Object.assign(row, patch);
      return row;
    }),
    moveTask,
    moveTaskIf: vi.fn(async (
      id: string,
      column: Task["column"],
      predicate: (live: Task) => boolean | Promise<boolean>,
    ) => {
      const row = byId.get(id)!;
      if (!(await predicate(row)) || row.column === column) return { task: row, moved: false };
      row.column = column;
      return { task: row, moved: true };
    }),
    transitionQueuedEpisode: vi.fn(async (id: string) => ({ appended: true, task: byId.get(id)! })),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getRootDir: vi.fn(() => root),
    getTasksDir: vi.fn(() => tasksDir),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as TaskStore;

  const scheduler = new Scheduler(store, { holdReleaseClock: () => Date.parse("2026-06-01T00:00:00.000Z") });
  (scheduler as unknown as { running: boolean }).running = true;
  return { store, listTasks, getTask, scheduler, tasks: rows };
}

/**
 * The board reads that belong to a PASS, as distinct from the two one-shot startup scans
 * (`overlapBlockerHydration` and the repo-mismatch watcher). Those are `startupMemo: true`: served from
 * the cross-process memo when another process already paid for them, and never on the release path.
 * Counting them against a release-pass budget would credit RUFU-1207 with a saving it did not make and
 * hide a real one behind a constant +2.
 */
function passBoardReads(calls: unknown[][]): Record<string, unknown>[] {
  return calls
    .map((call) => (call[0] ?? {}) as Record<string, unknown>)
    .filter((options) => options.startupMemo !== true && options.column === undefined);
}

const lanesOf = (rows: Task[]) => rows.map((row) => `${row.id}:${row.column}`).sort();

describe("scheduler tick board read shape (RUFU-1207 AC4)", () => {
  beforeEach(() => resetHoldReleaseInstrumentation());
  afterEach(async () => {
    while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
  });

  it("asks the store for the sweep's declared field set, and not for a slim read", async () => {
    const run = await harness([{ id: "REL-1", column: "todo" }], "declared");
    await run.scheduler.schedule();

    const reads = passBoardReads(run.listTasks.mock.calls);
    expect(reads.length).toBeGreaterThan(0);
    for (const call of reads) {
      // `slim: true` re-derives `steps` from each card's PROMPT.md - a value no release decision is
      // computed from - and declares nothing, so it ships every wide column. The collapse goes the other
      // way. An explicit `slim: false` is a different thing: a wide read the admission dimension re-read
      // states for its own documented reason, not a drift back to the old shape.
      expect(call.slim).not.toBe(true);
      expect(call.excludeLog).toBe(true);
      expect(call.includeArchived).toBe(false);
      expect(call.startupMemo).not.toBe(true);
      // Every read that declares a field set declares THE field set, so no site can drift wider.
      if (call.fields !== undefined) expect(call.fields).toEqual([...SWEEP_READ_FIELDS]);
    }
    // And the release-decision read is one of those declaring reads. A tick whose board read silently
    // went back to selecting every column would carry `fields` nowhere.
    expect(reads.some((call) => call.fields !== undefined && call.derive === false)).toBe(true);
  });

  it("pays for the release-decision board read ONCE per tick, with the sweep paying zero", async () => {
    const run = await harness([{ id: "REL-1", column: "todo" }], "declared");
    await run.scheduler.schedule();

    /*
    Before RUFU-1207 the release path issued FOUR unfiltered board reads where its own history issued
    three: a fork re-base had left two identical adjacent reads at the post-sweep site, and the sweep
    read the same rows a second time in its own shape. Three remain and each has a distinct job, named
    here because AC4 allows a remaining read only when its reason is named:
      1. the tick's read (`schedulerBoardRead()`), which is the one HANDED to the sweep;
      2. the post-sweep re-read, which must see the rows AFTER the releases landed rather than the
         snapshot the releases invalidated (it keeps `startupMemo: false` for exactly that reason);
      3. the admission dimension re-read, which RUFU-698 moved to once per pass because the serialized
         admission drain can change the live rows while the pass runs.
    Reads 2 and 3 are freshness reads with a documented reason. What is gone is the duplicate and the
    sweep's own read. The bound is the count AFTER the collapse, so a fourth read is a regression.
    */
    expect(passBoardReads(run.listTasks.mock.calls).length).toBeLessThanOrEqual(3);
    // The sweep issued none of them: it was handed the rows. Proved by call shape rather than an
    // internal counter - the sweep's own read is the one carrying selection/IR tallies.
    const sweepShapedReads = run.listTasks.mock.calls.filter((call) => {
      const options = (call[0] ?? {}) as Record<string, unknown>;
      return options.selectionCache !== undefined;
    });
    expect(sweepShapedReads).toHaveLength(0);
    // ...and a release still happened, so "zero reads for the sweep" is not "the sweep skipped work".
    expect(lanesOf(run.tasks)).toContain("REL-1:in-progress");
  });

  it("still refuses a second card at the capacity boundary on the narrower rows (semaphore consumer intact)", async () => {
    /*
    `recoverIdleSemaphoreLeak` -> `persistedTopLevelAgentSlots` is the tick's largest non-sweep consumer:
    it counts the agent slots already held so the concurrency gate cannot over-release. It reads lane,
    status and the pause fields off the very rows the declared read now carries. If the narrower shape
    had starved it, this board would release BOTH candidates into a `maxConcurrent: 1` WIP lane - the
    visible harm would be an over-committed project, not a red comment in a doc.
    */
    const run = await harness(
      [
        { id: "BUSY-1", column: "in-progress", agentSessionId: "session-busy" },
        { id: "CAND-1", column: "todo" },
        { id: "CAND-2", column: "todo" },
      ],
      "declared",
      { maxConcurrent: 1 },
    );
    await run.scheduler.schedule();

    expect(lanesOf(run.tasks)).toContain("BUSY-1:in-progress");
    expect(run.tasks.filter((row) => row.column === "todo").map((row) => row.id).sort()).toEqual([
      "CAND-1",
      "CAND-2",
    ]);
    // The consumers read the board they were handed rather than re-reading per card: three candidates
    // and no per-card board traffic, which is what "the read was collapsed, not moved" has to mean.
    expect(run.getTask.mock.calls.length).toBeLessThan(run.tasks.length);
  });

  it("refuses the seed card and releases the planned card, identically under both shapes", async () => {
    const seeds: Seed[] = [
      { id: "REL-1", column: "todo" },
      { id: "SEED-1", column: "todo", seed: true },
    ];
    const slim = await harness(seeds, "slim", { maxConcurrent: 4 });
    const declared = await harness(seeds, "declared", { maxConcurrent: 4 });

    await slim.scheduler.schedule();
    await declared.scheduler.schedule();

    // The FN-245 canary: unplanned stays refused, on the narrower row set as on the wider one.
    expect(lanesOf(slim.tasks)).toEqual(["REL-1:in-progress", "SEED-1:todo"]);
    expect(lanesOf(declared.tasks)).toEqual(lanesOf(slim.tasks));
  });

  it("WITNESS: refuses the card when a field the gate reads is missing (this probe can fail)", async () => {
    // The admission ticket is worthless if the behavioural probe cannot see a missing field. This is the
    // deliberately WRONG shape: the declared read minus `workflowStepResults`, which IS in the declared
    // set precisely because the Plan Review gate reads it - the refusal this card measured in the field
    // is literally `awaiting-planning:plan-review-pending`. Removing the column must flip the outcome
    // from released to held; if this case ever reports the card released anyway, the equivalence
    // assertion above has silently become vacuous and is not evidence of shape neutrality at all.
    const wrong = await harness([{ id: "REL-1", column: "todo" }], "declared", {
      maxConcurrent: 4,
      dropFields: ["workflowStepResults"],
    });
    await wrong.scheduler.schedule();

    // The rows the sweep was handed really are wrong (the live board still carries the gate evidence),
    // or the witness proves nothing about the sweep.
    const handed = (await (wrong.listTasks as unknown as () => Promise<Task[]>)()) as Task[];
    expect(handed).toHaveLength(1);
    expect(handed[0]!.workflowStepResults).toBeUndefined();
    expect(wrong.tasks[0]!.workflowStepResults.length).toBeGreaterThan(0);
    expect(lanesOf(wrong.tasks)).toEqual(["REL-1:todo"]);
  });
});
