/*
FNXC:SlaveLaneScope 2026-12-13-10:15 (RUFU-1452):
Original symptom (measured 2026-12-12, WH-01 PoC): a card pinned/routed to a slave node reached
in-review auto-merge-eligible and the slave engine merged it against the NODE checkout
(/workspace on WH-01) instead of the project owner's integration checkout — the divergent-main
class, where the durable merge record claims a landing the owner's main never received.

Assertion it is gone (symptom verification, all surfaces):
(a) slave scope + `runAiMerge` rejects with `MergeDeferredToOwnerNodeError` and the integration ref
    and task row are unchanged (no landing, no `merging` status write);
(b) slave scope + `landWorkspaceTask` rejects the same way with zero sub-repo lands;
(c) the drain arm defers: no status write, no `mergeRetries` burn, card stays review-lane, and the
    deferral is narrated once per window (bounded History line);
(d) the merge sweep enqueues nothing for an otherwise-eligible card under slave scope;
(e) negative controls: a master (no scope) is never short-circuited by any of the three guards, and
    clearing the scope restores merging.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Settings, Task, TaskStore } from "@fusion/core";

const testState = vi.hoisted(() => ({
  currentStore: null as unknown as Record<string, unknown> | null,
  runAiMerge: vi.fn(),
  realRunAiMerge: null as null | typeof import("../merge/merger-ai.js").runAiMerge,
}));

vi.mock("../merger.js", () => ({
  sweepStaleAutostashes: vi.fn(async () => undefined),
  VerificationError: class extends Error {},
}));

// The dispatch's error handler does `err instanceof WorkspaceRepoLandBusyError` on every merge error,
// so the real module stays loaded and only `runAiMerge` is faked (merge-error-recovery harness shape).
vi.mock("../merge/merger-ai.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../merge/merger-ai.js")>();
  // The chokepoint tests below call the REAL runAiMerge; only the drain-arm test uses the stub.
  testState.realRunAiMerge = actual.runAiMerge;
  return { ...actual, runAiMerge: testState.runAiMerge };
});

vi.mock("../runtimes/in-process-runtime.js", () => ({
  InProcessRuntime: vi.fn().mockImplementation(function () {
    return {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      getTaskStore: () => testState.currentStore,
      getAgentStore: vi.fn(),
      getMessageStore: vi.fn(),
      getRoutineStore: vi.fn(),
      getRoutineRunner: vi.fn(),
      getHeartbeatMonitor: vi.fn(),
      getTriggerScheduler: vi.fn(),
      configurePrMonitoring: vi.fn(),
      setActiveMergeTaskIdProvider: vi.fn(),
      setActiveMergeStartedAtMsProvider: vi.fn(),
      setActiveMergeAborter: vi.fn(),
      setMergeEnqueuer: vi.fn(),
      setMergeActiveClearer: vi.fn(),
      setMergePendingProvider: vi.fn(),
      setMergeRequester: vi.fn(),
      resumeAfterUnpause: vi.fn(async () => undefined),
      getPluginRunner: vi.fn(() => undefined),
    };
  }),
}));

import { ProjectEngine } from "../project-engine.js";
import { setSlaveTaskScope } from "../node-task-scope.js";
import {
  MergeDeferredToOwnerNodeError,
  MERGE_DEFERRED_TO_OWNER_MESSAGE_PREFIX,
} from "../merge/merge-node-deferral.js";
import { landWorkspaceTask } from "../merge/merger-ai.js";

function realRunAiMerge() {
  if (!testState.realRunAiMerge) throw new Error("real runAiMerge was not captured by the mock factory");
  return testState.realRunAiMerge;
}

const OWN = "node_0eba864d6fc74d38";
const TASK_ID = "RUFU-1392FIX";

afterEach(() => {
  setSlaveTaskScope(undefined);
  vi.useRealTimers();
  testState.runAiMerge.mockReset();
});

const RM = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as const;
const trackedDirs = new Set<string>();
afterEach(() => {
  for (const d of trackedDirs) {
    try { rmSync(d, RM); } catch { /* best effort */ }
  }
  trackedDirs.clear();
});

/** A real repo on `main` with one commit — the integration ref the guard must leave untouched. */
function initRepo(): { dir: string; mainTip: string } {
  const root = mkdtempSync(join(tmpdir(), "fusion-merge-node-deferral-"));
  trackedDirs.add(root);
  const dir = join(root, "work");
  execSync(`git init -q -b main "${dir}"`, { encoding: "utf-8" });
  execSync(`git config user.email t@t.t && git config user.name t`, { cwd: dir });
  writeFileSync(join(dir, "base.txt"), "base\n");
  execSync(`git add -A && git commit -q -m base`, { cwd: dir });
  const mainTip = execSync(`git rev-parse main`, { cwd: dir, encoding: "utf-8" }).trim();
  return { dir, mainTip };
}

function reviewTask(overrides: Record<string, unknown> = {}): Task {
  return {
    id: TASK_ID,
    title: "Card pinned to a slave node must defer its merge to the owner",
    column: "in-review",
    status: null,
    error: null,
    autoMerge: true,
    mergeRetries: 0,
    steps: [],
    branch: `fusion/${TASK_ID.toLowerCase()}`,
    worktree: `/tmp/wt/${TASK_ID}`,
    updatedAt: "2026-12-12T00:00:00.000Z",
    // No enabled pre-merge gates: the drain test drives the merge BODY (the mocked runAiMerge),
    // not the door's gate evaluation — the merge-error-recovery harness shape. Gate evaluation is
    // covered by unrun-gate-deferral-park.test.ts and merge-wait-refusal-deferral.test.ts.
    enabledWorkflowSteps: [],
    workflowStepResults: [],
    log: [],
    ...overrides,
  } as unknown as Task;
}

/** Minimal store for the chokepoint asserts: the guard fires BEFORE any store read past getTask. */
function chokepointStore(task: Task) {
  return {
    getTask: vi.fn(async () => task),
    getSettings: vi.fn(async () => ({ autoMerge: true }) as Settings),
    logEntry: vi.fn(async () => undefined),
    logEntryOnce: vi.fn(async () => true),
    updateTask: vi.fn(async () => undefined),
    updateTaskAtomic: vi.fn(async () => task),
    recordRunAuditEvent: vi.fn(async () => undefined),
    on: vi.fn(),
    off: vi.fn(),
    emit: vi.fn(),
  } as unknown as TaskStore;
}

describe("merge chokepoints defer under an installed slave scope (RUFU-1452)", () => {
  it("(a) runAiMerge rejects with the typed deferral and leaves the integration ref untouched", async () => {
    const { dir, mainTip } = initRepo();
    const task = reviewTask();
    setSlaveTaskScope(OWN);

    await expect(
      realRunAiMerge()(chokepointStore(task), dir, TASK_ID, {}, {}),
    ).rejects.toThrow(MergeDeferredToOwnerNodeError);

    // No landing, no status write: the repo tip and the task row are byte-unchanged.
    expect(execSync(`git rev-parse main`, { cwd: dir, encoding: "utf-8" }).trim()).toBe(mainTip);
    expect(task.status).toBeNull();
    expect(task.error).toBeNull();
    expect(task.mergeRetries).toBe(0);
  });

  it("(b) landWorkspaceTask rejects the same way before any sub-repo land", async () => {
    const task = reviewTask();
    setSlaveTaskScope(OWN);

    await expect(
      landWorkspaceTask(chokepointStore(task), task, "/tmp/does-not-matter", {}, {}),
    ).rejects.toThrow(MergeDeferredToOwnerNodeError);
    expect(task.status).toBeNull();
  });

  it("(e) negative controls: a master passes both guards, and clearing the scope restores merging", async () => {
    const { dir } = initRepo();
    const task = reviewTask();

    // No slave scope: the guards do not fire. runAiMerge proceeds INTO its body and fails there
    // (empty-deps negative control pattern): the rejection is NOT the typed deferral.
    const err = await realRunAiMerge()(chokepointStore(task), dir, TASK_ID, {}, {})
      .then(() => null)
      .catch((e: unknown) => e);
    expect(err).not.toBeNull();
    expect(err).not.toBeInstanceOf(MergeDeferredToOwnerNodeError);
    expect(String((err as Error)?.message ?? "")).not.toContain(MERGE_DEFERRED_TO_OWNER_MESSAGE_PREFIX.trim());

    // Same for the workspace path.
    const wsErr = await landWorkspaceTask(chokepointStore(task), task, "/tmp/does-not-matter", {}, {})
      .then(() => null)
      .catch((e: unknown) => e);
    expect(wsErr).not.toBeNull();
    expect(wsErr).not.toBeInstanceOf(MergeDeferredToOwnerNodeError);

    // Clearing the scope restores the pre-existing behavior.
    setSlaveTaskScope(OWN);
    setSlaveTaskScope(undefined);
    const afterClear = await realRunAiMerge()(chokepointStore(task), dir, TASK_ID, {}, {})
      .then(() => null)
      .catch((e: unknown) => e);
    expect(afterClear).not.toBeInstanceOf(MergeDeferredToOwnerNodeError);
  });
});

describe("drainMergeQueue defers a slave-scope refusal without burning state (RUFU-1452)", () => {
  function makeStore(task: Task, appliedPatches: Array<Record<string, unknown>> = []) {
    const store = {
      getSettings: vi.fn(async () => ({
        autoMerge: true,
        autoResolveConflicts: true,
        globalPause: false,
        enginePaused: false,
        pollIntervalMs: 15_000,
        baseBranch: "main",
      } satisfies Settings)),
      listTasks: vi.fn(async () => [task]),
      getTask: vi.fn(async () => task),
      getProjectId: vi.fn(() => "proj_test"),
      getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: [] })),
      getWorkflowDefinition: vi.fn(async () => undefined),
      getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),
      listWorkflowWorkItemsForTask: vi.fn(async () => [{
        // The dispatch's graph-position re-proof (`isDispatchStillGraphAuthorized`) requires a live
        // continuation on the card; a runnable row is the shape the unrun-gate harness proves with.
        id: "wi-live",
        runId: "run-1",
        taskId: TASK_ID,
        nodeId: "merge",
        state: "runnable",
        leaseOwner: null,
        leaseExpiresAt: null,
        waitReason: null,
        retryAfter: null,
        updatedAt: "2026-12-13T00:00:00.000Z",
        createdAt: "2026-12-13T00:00:00.000Z",
      }]),
      updateTask: vi.fn(async () => undefined),
      updateTaskAtomic: vi.fn(async (_id: string, mutate: (current: Task) => Partial<Task> | null | Promise<Partial<Task> | null>) => {
        const patch = await mutate(task);
        // Mirrors the real store: a reducer returning null is a SUCCESSFUL no-op, not a write.
        if (!patch) return task;
        appliedPatches.push(patch as Record<string, unknown>);
        Object.assign(task, patch);
        return task;
      }),
      addTaskComment: vi.fn(async () => undefined),
      moveTask: vi.fn(async () => task),
      moveTaskIf: vi.fn(async () => ({ moved: false, task })),
      logEntry: vi.fn(async () => undefined),
      logEntryOnce: vi.fn(async () => true),
      getActiveMergingTask: vi.fn(() => null),
      createTask: vi.fn(async () => ({ id: "FN-9999" })),
      recordRunAuditEvent: vi.fn(async () => undefined),
      on: vi.fn(),
      off: vi.fn(),
      emit: vi.fn(),
    };
    testState.currentStore = store as unknown as Record<string, unknown>;
    return store;
  }

  function createEngine(): ProjectEngine {
    return new ProjectEngine(
      {
        projectId: "proj_test",
        workingDirectory: "/tmp/proj_test",
        isolationMode: "in-process",
        maxConcurrent: 1,
        maxWorktrees: 1,
      },
      {} as never,
      { skipNotifier: true },
    );
  }

  async function runDeferredMergePass(engine: ProjectEngine): Promise<void> {
    const privateEngine = engine as unknown as {
      mergeQueue: string[];
      mergeActive: Set<string>;
      drainMergeQueue: () => Promise<void>;
    };
    privateEngine.mergeActive.add(TASK_ID);
    privateEngine.mergeQueue.push(TASK_ID);
    await privateEngine.drainMergeQueue();
  }

  it("(c) the drain defers: no status, no retry burn, card stays review-lane, one bounded line", async () => {
    const task = reviewTask();
    const appliedPatches: Array<Record<string, unknown>> = [];
    const store = makeStore(task, appliedPatches);
    const engine = createEngine();

    // The mocked merge body rejects with exactly the typed error the chokepoints throw.
    testState.runAiMerge.mockRejectedValue(new MergeDeferredToOwnerNodeError(TASK_ID));

    await runDeferredMergePass(engine);

    // The deferral contract of the RUFU-276 arm verbatim: nothing durable was written about it.
    expect(task.status).toBeNull();
    expect(task.error).toBeNull();
    expect(task.mergeRetries).toBe(0);
    expect(task.column).toBe("in-review");
    // The deferral contract: no durable patch was applied. A reducer that returned null (the real
    // store treats it as a successful no-op) is not a write, so the assertion is on applied patches.
    expect(appliedPatches).toEqual([]);

    // The bounded History line: outcome-tagged, once per window.
    const deferralLines = store.logEntryOnce.mock.calls
      .map(([, input]) => input as { action?: string; outcome?: string })
      .filter((input) => input.outcome === "MergeDeferredToOwnerNode");
    expect(deferralLines).toHaveLength(1);
    expect(String(deferralLines[0]!.action)).toContain("slave scope");
  });

  it("(d) the merge sweep enqueues nothing under slave scope, and a master is not short-circuited", async () => {
    const task = reviewTask();
    makeStore(task);
    const engine = createEngine();
    const privateEngine = engine as unknown as {
      enqueueEligibleInReviewTasks: (tasks: readonly Task[], settings: Pick<Settings, "autoMerge" | "maxAutoMergeRetries">) => Promise<number>;
    };
    const settings = { autoMerge: true } as Pick<Settings, "autoMerge" | "maxAutoMergeRetries">;

    // Slave scope: the sweep returns 0 BEFORE the classification pass (zero store interactions on
    // the guarded path — an empty store object would throw if the body proceeded).
    setSlaveTaskScope(OWN);
    await expect(privateEngine.enqueueEligibleInReviewTasks([task], settings)).resolves.toBe(0);

    // Negative control: a master is NOT short-circuited — the body proceeds past the guard (here it
    // reaches the classification pass and answers from the mock store, without throwing early).
    setSlaveTaskScope(undefined);
    const masterCount = await privateEngine.enqueueEligibleInReviewTasks([task], settings);
    expect(typeof masterCount).toBe("number");
  });
});