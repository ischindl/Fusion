/*
FNXC:PromptWriteOutputBudget 2026-11-30-09:25 (RUFU-1067):
Ownership of the oversized-specification park.

The structural gap is RUFU-485's, restated for a different cause: a card parked at the prompt-write output
budget sits `status:"failed"`, which has NO planning claimant at all — triage's todo discovery excludes
`failed`, `reconcile-stranded-hold-continuation` answers `retry-owned` for any failed card, and
`describeTaskRecoveryOwner` reads only the two retry fields this park deliberately does not spend. Without
this sweep the park's own sentence ("This card is re-admitted automatically once its spec changes") would
be a promise no lane keeps, which is the RUFU-629 class: prose describing an action nobody takes.

The premise is CONTENT, not elapsed time, so the hardest assertions here are the ones that refuse:
unchanged bytes re-admit nothing, and content the sweep already re-admitted once re-admits nothing again.
An unbounded content-keyed repair oscillates and burns one planner session per maintenance pass — a faster
failure than the park it replaced.
*/
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildManualRetryResetPatch,
  PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY,
  type Settings,
  type Task,
  type TaskPromptWriteOutputBudgetEpisode,
  type TaskStore,
  type WorkflowIr,
} from "@fusion/core";

import { SelfHealingManager } from "../self-healing.js";
import { getPromptPath } from "../execution/spec-staleness.js";
import {
  advancePromptWriteOutputBudgetEpisode,
  buildPromptWriteOutputBudgetError,
  PROMPT_WRITE_OUTPUT_BUDGET_LIMIT,
  promptWriteOutputBudgetPatch,
} from "../healing/prompt-write-output-budget.js";
import { computeSpecFingerprint } from "../healing/deterministic-spec-rejection.js";

const MIN = 60_000;
const stale = (ms: number) => new Date(Date.now() - ms).toISOString();
const aged = () => new Date(Date.now() - 20 * MIN);
const TASK_ID = "RUFU-1044-PARK";

/** The document the author's own output budget refused: complete, and larger than one message can emit. */
const REFUSED_SPEC = [
  "## Original Description",
  "Republish the oversized specification.",
  "",
  "## What This Delivers",
  "The card moves.".padEnd(60_000, "."),
  "",
  "## Steps",
  "1. Publish in parts.",
].join("\n");
/** An operator's repair: the oversized block is gone, so the next attempt is a different fact. */
const REPAIRED_SPEC = [
  "## Original Description",
  "Republish the oversized specification.",
  "",
  "## What This Delivers",
  "The card moves.",
  "",
  "## Steps",
  "1. Publish in parts.",
].join("\n");
const SECOND_REPAIR = `${REPAIRED_SPEC}\n\n## Acceptance Criteria\nA second, genuinely different edit.`;

function planningIr(): WorkflowIr {
  return {
    version: "v2",
    columns: [
      { id: "todo", name: "Planning", traits: [{ trait: "intake" }] },
      { id: "wip", name: "WIP", traits: [{ trait: "in-progress" }] },
      { id: "done", name: "Done", traits: [{ trait: "done" }] },
    ],
    nodes: [
      { id: "plan", type: "prompt", column: "todo" },
      { id: "execute", type: "prompt", column: "wip" },
    ],
    edges: [],
  } as unknown as WorkflowIr;
}

/**
 * A card parked by the real writer: the episode comes from `advancePromptWriteOutputBudgetEpisode` run to
 * the declared ceiling, and the error from `buildPromptWriteOutputBudgetError`, so the sweep is exercised
 * against the exact shape triage persists — not a hand-set `status` that the candidacy predicate is free
 * to reject and no one would notice.
 */
function parkedTask(overrides: Record<string, unknown> = {}): Task {
  let task = {} as Task;
  for (let attempt = 0; attempt < PROMPT_WRITE_OUTPUT_BUDGET_LIMIT; attempt += 1) {
    const step = advancePromptWriteOutputBudgetEpisode(task, { specContent: REFUSED_SPEC, now: aged });
    task = { sourceMetadata: promptWriteOutputBudgetPatch(step.episode).sourceMetadataPatch } as Task;
  }
  const episode = (task.sourceMetadata as Record<string, TaskPromptWriteOutputBudgetEpisode>)[PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY];
  expect(episode.escalation).toBe("park");
  return {
    id: TASK_ID,
    title: "Republish a specification larger than one message",
    description: "",
    column: "todo",
    status: "failed",
    error: buildPromptWriteOutputBudgetError({
      attempts: episode.truncationCount,
      specBytes: Buffer.byteLength(REFUSED_SPEC, "utf8"),
      limit: PROMPT_WRITE_OUTPUT_BUDGET_LIMIT,
    }),
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: stale(90 * MIN),
    updatedAt: stale(20 * MIN),
    columnMovedAt: stale(90 * MIN),
    // The park borrows neither counter, so both are still null here — the state that has no claimant.
    recoveryRetryCount: null,
    nextRecoveryAt: null,
    workflowStepResults: [],
    sourceMetadata: task.sourceMetadata,
    ...overrides,
  } as unknown as Task;
}

let tasksDir = "";

function harness(task: Task, options: { specContent?: string | null; isTaskActive?: (id: string) => boolean; settings?: Partial<Settings>; planningLane?: boolean } = {}) {
  const logged: string[] = [];
  const audit: Array<Record<string, unknown>> = [];
  const updates: Array<Record<string, unknown>> = [];
  const moves: string[] = [];
  const ir = options.ir === null ? null : planningIr();
  if (options.planningLane === false && ir) {
    // No planner claims this card's column any more: the sweep cannot prove a re-plan will ever happen,
    // so it must leave the park rather than hand the card a planning signal nothing reads.
    (ir.nodes as Array<{ column: string }>).splice(0, 1);
    (ir.columns as Array<{ id: string; traits: Array<{ trait: string }> }>).forEach((column) => {
      if (column.id === "todo") column.traits = [{ trait: "backlog" } as never];
    });
  }

  // The spec on disk IS the premise, so the harness writes the real file at the real path.
  const promptPath = getPromptPath(tasksDir, task.id);
  rmSync(dirname(promptPath), { recursive: true, force: true });
  mkdirSync(dirname(promptPath), { recursive: true });
  const content = options.specContent === undefined ? REFUSED_SPEC : options.specContent;
  if (content !== null) writeFileSync(promptPath, content, "utf8");

  // Real key-level merge semantics: the sweep's episode write is key-level, and a fake that assign'd the
  // patch whole would hide any sibling key it destroyed.
  const applyPatch = (row: Task, patch: Record<string, unknown>) => {
    const { sourceMetadataPatch, ...rest } = patch as { sourceMetadataPatch?: Record<string, unknown> } & Record<string, unknown>;
    Object.assign(row, rest);
    if (sourceMetadataPatch) {
      const next = { ...(row.sourceMetadata ?? {}) } as Record<string, unknown>;
      for (const [key, value] of Object.entries(sourceMetadataPatch)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      row.sourceMetadata = next;
    }
  };

  const store = {
    getSettings: async () => ({ globalPause: false, enginePaused: false, autoMerge: true, ...options.settings } as Settings),
    listTasks: async () => [task],
    getTask: async (id: string) => (id === task.id ? task : undefined),
    updateTaskAtomic: async (_id: string, updater: (live: Task) => unknown) => {
      const patch = await updater(task);
      if (patch) {
        updates.push(patch as Record<string, unknown>);
        applyPatch(task, patch as Record<string, unknown>);
        task.updatedAt = new Date().toISOString();
      }
      return task;
    },
    logEntry: async (_id: string, message: string) => { logged.push(message); },
    recordRunAuditEvent: async (event: Record<string, unknown>) => { audit.push(event); },
    // Every lifecycle move is recorded: the repair is in place, so a sweep that moved a column broke
    // lifecycle containment and this array is how the test sees it.
    moveTask: async (_id: string, column: string) => { moves.push(column); },
    handoffTaskToReview: async (_id: string) => { moves.push("review"); },
    withPlanningLifecycleLock: async (_id: string, operation: () => Promise<unknown>) => operation(),
    getTaskWorkflowSelection: () => (ir ? { workflowId: "wf-1067" } : undefined),
    getWorkflowDefinition: async (id: string) => (ir && id === "wf-1067" ? { ir } : undefined),
    listWorkflowDefinitions: async () => (ir ? [{ ir }] : []),
    getRootDir: () => "/repo",
    getTasksDir: () => tasksDir,
    writePrompt: async (_id: string, next: string) => { writeFileSync(promptPath, next, "utf8"); },
    workflowDefinitionEpoch: () => 0,
  } as unknown as TaskStore;

  return {
    task,
    store,
    logged,
    audit,
    updates,
    moves,
    setSpec: (next: string) => writeFileSync(promptPath, next, "utf8"),
    promptBytes: () => readFileSync(promptPath, "utf8"),
    episode: () => task.sourceMetadata?.[PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY] as TaskPromptWriteOutputBudgetEpisode | undefined,
    manager: new SelfHealingManager(store, { rootDir: "/repo", isTaskActive: options.isTaskActive }),
  };
}

const rowsOf = (audit: Array<Record<string, unknown>>, mutationType: string) =>
  audit.filter((event) => event.mutationType === mutationType);
const REPAIR_ROW = "task:reconcile-prompt-write-output-budget-parks";
const NO_ACTION_ROW = "task:reconcile-prompt-write-output-budget-parks-no-action";

beforeAll(() => {
  tasksDir = mkdtempSync(join(tmpdir(), "rufu-1067-ownership-"));
});
afterAll(() => {
  rmSync(tasksDir, { recursive: true, force: true });
});

describe("reconcilePromptWriteOutputBudgetParks (RUFU-1067)", () => {
  it("re-queues planning once when the spec on disk differs from the refused bytes, in place", async () => {
    const { task, logged, audit, moves, updates, manager, episode } = harness(parkedTask(), { specContent: REPAIRED_SPEC });

    await expect(manager.reconcilePromptWriteOutputBudgetParks()).resolves.toBe(1);

    expect(task.status).toBe("needs-replan");
    expect(task.error).toBeNull();
    // In place: a planning re-queue is a status write, never a lane move, and never a pause.
    expect(moves).toEqual([]);
    expect(task.column).toBe("todo");
    expect(task.paused ?? false).toBe(false);
    expect(updates).toHaveLength(1);
    expect(logged.join(" ")).toContain("prompt-write output-budget park lifted");

    // The repair holds the count (RUFU-485's reasoning): the next identical attempt parks immediately
    // instead of spending two more full sessions, and stamps the bytes that earned this one repair.
    expect(episode()?.escalation).toBe("hold");
    expect(episode()?.truncationCount).toBe(PROMPT_WRITE_OUTPUT_BUDGET_LIMIT);
    expect(episode()?.staleSpecFingerprint).not.toBeUndefined();

    const repair = rowsOf(audit, REPAIR_ROW);
    expect(repair).toHaveLength(1);
    expect(repair[0]).toMatchObject({
      taskId: TASK_ID,
      agentId: "self-healing",
      domain: "database",
      target: TASK_ID,
      metadata: { taskId: TASK_ID, column: "todo", truncationCount: PROMPT_WRITE_OUTPUT_BUDGET_LIMIT, outcome: "re-admitted" },
    });
    // ids / column / counts / fixed enum only — the fingerprint and the runtime sentence stay off the row.
    expect(Object.keys(repair[0]!.metadata as object).sort()).toEqual(
      ["attemptLimit", "column", "outcome", "taskId", "truncationCount", "withheldAgeMs"],
    );
  });

  it("refuses unchanged bytes, a spec that never moved, and content it already re-admitted once", async () => {
    // Unchanged: the next attempt is the same fact the ceiling just stopped.
    const unchanged = harness(parkedTask());
    await expect(unchanged.manager.reconcilePromptWriteOutputBudgetParks()).resolves.toBe(0);
    expect(unchanged.task.status).toBe("failed");
    expect(rowsOf(unchanged.audit, NO_ACTION_ROW)[0]).toMatchObject({ metadata: { outcome: "spec-unchanged" } });
    expect(unchanged.updates).toHaveLength(0);

    // One repair grants exactly one attempt. The card re-parks three sessions later over DIFFERENT bytes,
    // and the operator then puts the first repaired content back: that content already bought its attempt,
    // so the sweep must refuse it - which is only provable because the reset ladder carries the stamp.
    const onceRepaired = harness(parkedTask(), { specContent: REPAIRED_SPEC });
    await expect(onceRepaired.manager.reconcilePromptWriteOutputBudgetParks()).resolves.toBe(1);
    const stamp = onceRepaired.episode()?.staleSpecFingerprint;
    expect(stamp).toBe(computeSpecFingerprint(REPAIRED_SPEC));

    onceRepaired.setSpec(SECOND_REPAIR);
    let reparkFrom = { sourceMetadata: onceRepaired.task.sourceMetadata } as Task;
    for (let attempt = 0; attempt < PROMPT_WRITE_OUTPUT_BUDGET_LIMIT; attempt += 1) {
      const step = advancePromptWriteOutputBudgetEpisode(reparkFrom, { specContent: SECOND_REPAIR, now: aged });
      reparkFrom = { sourceMetadata: promptWriteOutputBudgetPatch(step.episode).sourceMetadataPatch } as Task;
    }
    const reparked = (reparkFrom.sourceMetadata as Record<string, TaskPromptWriteOutputBudgetEpisode>)[PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY];
    expect(reparked.escalation).toBe("park");
    // The stamp survived the input-changed reset (the loss this test exists to catch).
    expect(reparked.staleSpecFingerprint).toBe(stamp);
    Object.assign(onceRepaired.task, {
      status: "failed",
      error: buildPromptWriteOutputBudgetError({ attempts: reparked.truncationCount, specBytes: 1, limit: PROMPT_WRITE_OUTPUT_BUDGET_LIMIT }),
      sourceMetadata: reparkFrom.sourceMetadata,
    });

    // File reverted to the content that was already re-admitted once: refuse, do not oscillate.
    onceRepaired.setSpec(REPAIRED_SPEC);
    await expect(onceRepaired.manager.reconcilePromptWriteOutputBudgetParks()).resolves.toBe(0);
    expect(onceRepaired.task.status).toBe("failed");
    expect(rowsOf(onceRepaired.audit, NO_ACTION_ROW).some((row) => (row.metadata as { outcome: string }).outcome === "already-repaired")).toBe(true);

    // An unreadable premise (file removed) is never a basis for a repair.
    const unreadable = harness(parkedTask(), { specContent: null });
    await expect(unreadable.manager.reconcilePromptWriteOutputBudgetParks()).resolves.toBe(0);
    expect(unreadable.task.status).toBe("failed");
    expect(rowsOf(unreadable.audit, NO_ACTION_ROW)[0]).toMatchObject({ metadata: { outcome: "spec-unreadable" } });
  });

  it("holds the park against a live session, an operator hold, and a card that left the planning lane", async () => {
    const live = harness(parkedTask(), { specContent: REPAIRED_SPEC, isTaskActive: (id) => id === TASK_ID });
    await expect(live.manager.reconcilePromptWriteOutputBudgetParks()).resolves.toBe(0);
    expect(live.task.status).toBe("failed");
    expect(rowsOf(live.audit, NO_ACTION_ROW)[0]).toMatchObject({ metadata: { outcome: "live-session" } });

    // An operator Retry owns this card now; the sweep may not drive it out from under them.
    const held = harness(parkedTask(), { specContent: REPAIRED_SPEC });
    Object.assign(held.task, { paused: true, pausedReason: "manual" });
    await expect(held.manager.reconcilePromptWriteOutputBudgetParks()).resolves.toBe(0);
    expect(rowsOf(held.audit, NO_ACTION_ROW)[0]).toMatchObject({ metadata: { outcome: "operator-held" } });

    // A card whose workflow has no planning-lane vocabulary cannot be proven to be re-plannable.
    const unplanned = harness(parkedTask({ column: "wip" }), { specContent: REPAIRED_SPEC });
    await expect(unplanned.manager.reconcilePromptWriteOutputBudgetParks()).resolves.toBe(0);
    expect(unplanned.task.status).toBe("failed");
    expect(rowsOf(unplanned.audit, NO_ACTION_ROW)[0]).toMatchObject({ metadata: { outcome: "left-planning-lane" } });
  });

  it("is not fooled by a foreign planning park, and one operator Retry re-arms the whole budget", async () => {
    // A `failed` card with this sentinel in its error but no readable episode is NOT a candidate: the
    // owner cannot prove the spec moved, so it must leave the card parked rather than re-admit on a guess.
    const noEpisode = parkedTask({ sourceMetadata: {} });
    const foreign = harness(noEpisode, { specContent: REPAIRED_SPEC });
    await expect(foreign.manager.reconcilePromptWriteOutputBudgetParks()).resolves.toBe(0);
    expect(foreign.audit).toHaveLength(0);

    // The pairing rule (RUFU-395): the Retry clears the key this park reads its own exhaustion from.
    expect(buildManualRetryResetPatch().sourceMetadataPatch).toMatchObject({
      [PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY]: null,
    });
  });
});
