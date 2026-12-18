import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Settings, Task, TaskStore } from "@fusion/core";
import { Scheduler, pathsOverlap, findFileScopeOverlaps } from "../scheduler.js";
import { getPromptPath } from "../execution/spec-staleness.js";
import { blockOuterDispatchWhenFileScopeLeaseHeld } from "../executor/file-scope-lease-dispatch-gate.js";
import { matchesScope } from "../merge/merger-file-scope.js";
import { resetCheckoutEmptinessProversForTesting } from "../worktree/checkout-emptiness.js";

/*
FNXC:OverlapScheduling 2026-12-18-20:15 (RUFU-1150):
The operator's blocking requirement for the append-only register exemption is SEAM AGREEMENT: the
scheduler admission arm and the executor pre-dispatch gate must honor the same class, and the gate
must reach it through the shared matcher rather than by duplicating the allowlist. This file proves
three things and only three: (1) the symptom pair - a WIP holder plus a candidate sharing only
`docs/run-audit.md` - dispatches through `Scheduler.schedule()` and passes the dispatch gate, while
the paired fixture also sharing `packages/core/src/store.ts` is blocked and stamped at BOTH seams;
(2) source-construct guards pinning that both matcher copies consume the single core predicate and
the gate carries no register-list handling of its own; (3) the merge-time and execution-time strict
matchers keep counting registration documents, so the exemption is queue-scheduling-only.
*/

const PASSED_PLAN_REVIEW = {
  workflowStepId: "plan-review",
  workflowStepName: "Plan Review",
  status: "passed" as const,
  source: "node" as const,
  phase: "pre-merge" as const,
};

// Materialise a minimal plan document for every fixture card so release is decided by overlap logic.
const tasksRoot = mkdtempSync(join(tmpdir(), "fusion-rufu1150-parity-"));
afterAll(() => rmSync(tasksRoot, { recursive: true, force: true }));

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-CANDIDATE",
    title: "candidate",
    description: "",
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    workflowStepResults: [PASSED_PLAN_REVIEW],
    createdAt: "2026-01-02T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    ...overrides,
  } as Task;
}

/** Shared store fake covering BOTH the scheduler admission pass and the pre-dispatch gate. */
function createStore(tasks: Task[], scopes: Record<string, string[]>, settings: Partial<Settings> = {}): TaskStore {
  for (const task of tasks) {
    mkdirSync(join(tasksRoot, task.id), { recursive: true });
    writeFileSync(getPromptPath(tasksRoot, task.id), `# ${task.title}\n\nPlanned fixture plan for ${task.id}.\n`, "utf8");
  }
  const updateTask = vi.fn(async (id: string, patch: Partial<Task>) => {
    const task = tasks.find((candidate) => candidate.id === id);
    if (task) Object.assign(task, patch);
    return task as Task;
  });
  const moveTask = vi.fn(async (id: string, column: Task["column"]) => {
    const task = tasks.find((candidate) => candidate.id === id);
    if (task) task.column = column;
    return task as Task;
  });
  const moveTaskIf = vi.fn(async (id: string, column: Task["column"], predicate: (live: Task) => boolean | Promise<boolean>) => {
    const task = tasks.find((candidate) => candidate.id === id);
    if (!task) return { task: task as unknown as Task, moved: false };
    if (!(await predicate(task)) || task.column === column) return { task, moved: false };
    const movedTask = await moveTask(id, column);
    return { task: movedTask ?? task, moved: true };
  });
  return {
    listTasks: vi.fn(async () => tasks),
    getSettings: vi.fn(async () => ({ maxConcurrent: 10, maxWorktrees: 10, groupOverlappingFiles: true, ...settings })),
    updateSettings: vi.fn(async () => ({ maxConcurrent: 10, maxWorktrees: 10, groupOverlappingFiles: true, ...settings })),
    parseFileScopeFromPrompt: vi.fn(async (id: string) => scopes[id] ?? []),
    updateTask,
    updateTaskAtomic: vi.fn(async (id: string, updater: (live: Task) => Partial<Task> | null | undefined) => {
      const task = tasks.find((candidate) => candidate.id === id);
      if (!task) return undefined;
      const patch = await updater(task);
      if (!patch) return undefined;
      Object.assign(task, patch);
      return task;
    }),
    moveTask,
    moveTaskIf,
    getTask: vi.fn(async (id: string) => tasks.find((task) => task.id === id) ?? null),
    logEntry: vi.fn(async () => undefined),
    transitionQueuedEpisode: vi.fn(async (id: string, transition: { signature: string; blockedBy: string | null; overlapBlockedBy: string | null; action: string }) => {
      const task = tasks.find((candidate) => candidate.id === id)!;
      await updateTask(id, {
        status: "queued",
        blockedBy: transition.blockedBy,
        overlapBlockedBy: transition.overlapBlockedBy,
      });
      task.queuedLogEpisodeSignature = transition.signature;
      return { appended: true, task };
    }),
    getRootDir: vi.fn(() => "/tmp/project"),
    getTasksDir: vi.fn(() => tasksRoot),
    on: vi.fn(),
    off: vi.fn(),
    recordRunAuditEvent: vi.fn(async () => undefined),
  } as unknown as TaskStore;
}

const REGISTER = "docs/run-audit.md";

describe("RUFU-1150 register-only overlap parity across both seams", () => {
  it("dispatches a register-only pair through Scheduler.schedule() and the dispatch gate", async () => {
    resetCheckoutEmptinessProversForTesting();
    const holder = makeTask({
      id: "FN-HOLDER", column: "in-progress", worktree: "/wt/fn-holder",
      autoMerge: false, createdAt: "2026-01-01T00:00:00.000Z",
    });
    const candidate = makeTask();
    const store = createStore([holder, candidate], {
      [holder.id]: [REGISTER, "packages/core/src/chat.ts"],
      [candidate.id]: [REGISTER, "packages/engine/src/scheduler.ts"],
    });

    // Seam 1: scheduler admission - the candidate moves to in-progress, no overlap stamp.
    const scheduler = new Scheduler(store);
    (scheduler as unknown as { running: boolean }).running = true;
    await scheduler.schedule();
    // moveTask carries an optional options argument; assert the dispatch pair only.
    expect((store.moveTask as ReturnType<typeof vi.fn>).mock.calls
      .some(([id, column]) => id === "FN-CANDIDATE" && column === "in-progress")).toBe(true);
    expect(candidate.overlapBlockedBy ?? null).toBeNull();

    // Seam 2: the executor pre-dispatch gate admits the same pair and stamps nothing.
    resetCheckoutEmptinessProversForTesting();
    const gateStore = createStore([holder, candidate], {
      [holder.id]: [REGISTER, "packages/core/src/chat.ts"],
      [candidate.id]: [REGISTER, "packages/engine/src/scheduler.ts"],
    });
    await expect(blockOuterDispatchWhenFileScopeLeaseHeld({
      store: gateStore, getRunContextFor: () => undefined,
    }, candidate)).resolves.toBe(false);
    expect(gateStore.transitionQueuedEpisode).not.toHaveBeenCalled();
    expect(candidate.overlapBlockedBy ?? null).toBeNull();
  });

  it("blocks the paired fixture sharing one code file at both seams", async () => {
    // Same two cards, but the intersection also contains packages/core/src/store.ts.
    const holder = makeTask({
      id: "FN-HOLDER", column: "in-progress", worktree: "/wt/fn-holder",
      autoMerge: false, createdAt: "2026-01-01T00:00:00.000Z",
    });
    const candidate = makeTask();
    const store = createStore([holder, candidate], {
      [holder.id]: [REGISTER, "packages/core/src/store.ts"],
      [candidate.id]: [REGISTER, "packages/core/src/store.ts"],
    });

    const scheduler = new Scheduler(store);
    (scheduler as unknown as { running: boolean }).running = true;
    await scheduler.schedule();
    expect(store.moveTask).not.toHaveBeenCalledWith("FN-CANDIDATE", "in-progress", expect.anything());
    expect(candidate.overlapBlockedBy).toBe("FN-HOLDER");

    const gateStore = createStore([holder, candidate], {
      [holder.id]: [REGISTER, "packages/core/src/store.ts"],
      [candidate.id]: [REGISTER, "packages/core/src/store.ts"],
    });
    await expect(blockOuterDispatchWhenFileScopeLeaseHeld({
      store: gateStore, getRunContextFor: () => undefined,
    }, candidate)).resolves.toBe(true);
    expect(gateStore.transitionQueuedEpisode).toHaveBeenCalledWith(candidate.id, expect.objectContaining({
      signature: `file-scope:${holder.id}`,
      overlapBlockedBy: holder.id,
    }));
  });

  it("reaches the class through ONE predicate: both matcher copies import it by name", () => {
    // Guard 1: the engine matcher's single rule calls the shared core predicate beside the barrel skip.
    const schedulerSource = readFileSync(
      new URL("../scheduler.ts", import.meta.url),
      "utf8",
    );
    const entryBodyStart = schedulerSource.indexOf("function entryPathsOverlap(");
    expect(entryBodyStart).toBeGreaterThan(-1);
    const nextDecl = schedulerSource.indexOf("\nexport function ", entryBodyStart + 1);
    const entryBody = schedulerSource.slice(entryBodyStart, nextDecl === -1 ? undefined : nextDecl);
    expect(entryBody, "entryPathsOverlap must call the shared register predicate").toContain(
      "isAppendOnlyRegisterOnlyMatch(path, blockerPath)",
    );
    expect(entryBody, "entryPathsOverlap must keep the barrel skip beside the register skip").toContain(
      "isSharedBarrelOnlyMatch(path, blockerPath)",
    );

    // Guard 2: the dispatch gate was NOT edited into agreement - it still reaches the class through
    // `pathsOverlap` imported from ../scheduler.js and carries no register-list handling of its own.
    const gateSource = readFileSync(
      new URL("../executor/file-scope-lease-dispatch-gate.ts", import.meta.url),
      "utf8",
    );
    expect(gateSource, "the gate must value-import pathsOverlap from the scheduler").toContain(
      'from "../scheduler.js"',
    );
    expect(gateSource, "the gate must AND the lease classification with pathsOverlap").toContain(
      "pathsOverlap(candidateScope, holder.scope)",
    );
    expect(gateSource, "the gate must not carry its own register allowlist").not.toContain(
      "isAppendOnlyRegister",
    );
    expect(gateSource).not.toContain("docs/run-audit.md");

    // The shared matcher itself agrees with the report at the register-only pair.
    expect(pathsOverlap([REGISTER], [REGISTER])).toBe(false);
    expect(findFileScopeOverlaps([REGISTER, "src/a.ts"], [REGISTER, "src/a.ts"])).toEqual([
      { path: "src/a.ts", blockerPath: "src/a.ts" },
    ]);
  });

  it("does not reach the merge-time or execution-time strict matchers", () => {
    // Merge-time scope matching still counts a registration document like any other path.
    expect(matchesScope(REGISTER, [REGISTER])).toBe(true);
    expect(matchesScope("docs/run-audit.md", ["docs/run-audit.md", "docs/architecture.md"])).toBe(true);
    // The step-conflict matrix keeps its own private comparator: asserted by source construct.
    const stepSource = readFileSync(
      new URL("../execution/step-session-executor.ts", import.meta.url),
      "utf8",
    );
    expect(stepSource, "step-session-executor must keep its private pathsOverlap").toContain(
      "function pathsOverlap(",
    );
    expect(stepSource, "step-session-executor must not consume the register predicate").not.toContain(
      "isAppendOnlyRegisterOnlyMatch",
    );
    // The merge overlap guard stays git-derived and untouched by the predicate.
    const mergerGuardSource = readFileSync(
      new URL("../merge/merger-overlap-guard.ts", import.meta.url),
      "utf8",
    );
    expect(mergerGuardSource, "merger-overlap-guard must not consume the register predicate").not.toContain(
      "isAppendOnlyRegisterOnlyMatch",
    );
  });
});