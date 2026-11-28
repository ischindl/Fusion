/*
FNXC:MergeLandedRefVerdict 2026-11-28-04:05 (RUFU-1112):
Real-git reproduction of the false failure verdict on a DELIVERED card, and the two boundaries that
remove it.

The measured shape (RUFU-535, 2026-11-19): the card's work landed on `main` as `1276e7e9b8`,
finalization deleted `fusion/rufu-535`, and a second merge pass then asked git for that branch BY
NAME. git answered `fatal: Needed a single revision`, the raw `Command failed: ...` message rode out
of the merge lane, and the auto-merge pump's generic non-conflict arm wrote `status:"failed"` plus
that message onto a row that was already in its complete column. The card was simultaneously `done`
and `failed` for over two hours with no sweep owning it: `reclaimSelfOwnedBranchConflicts` reads only
hold/WIP/review lanes, `reconcile-stale-acquisition-conflict` refuses wrong-lane cards, and
`reconcileTerminalBranchConflictParks` requires `pausedReason=branch-conflict-unrecoverable`.

Every case here is driven against real git, because every claim is a claim about a repository:
- the branch-name delivery read resolves presence through the tri-state probe FIRST, so a deleted
  branch is an expected `absent` answer rather than a thrown command (AC2);
- the pump writer refuses to turn a merge-lane error into a delivery verdict for a card whose
  attribution is proven on the integration branch (AC1);
- and it still writes that verdict, unchanged, for every card whose delivery is NOT proven (AC3).
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Settings, Task, TaskStore } from "@fusion/core";
import {
  createLandHarness,
  gitIn,
  makeLandTask,
  prepareCardBranch,
  taskBranch,
} from "./_integration-land-repo-fixture.js";
import { landOneRepo } from "../merge/merger-ai.js";
import { MERGE_SOURCE_BRANCH_VANISHED } from "../merge/landed-ref-vanished-verdict.js";

const testState = vi.hoisted(() => ({
  runAiMerge: null as ((...args: unknown[]) => Promise<unknown>) | null,
  currentStore: null as (TaskStore & EventEmitter) | null,
}));

/*
The pump writer is the subject of the second suite, so `runAiMerge` is replaced by a rejection that
carries the measured byte sequence — the same way `post-finalize-verification-noop.real-git.test.ts`
injects its verification failure. `importOriginal` keeps the module's other exports REAL, which the
first suite needs: it drives the actual `landOneRepo`.
*/
vi.mock("../merge/merger-ai.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../merge/merger-ai.js")>();
  return {
    ...actual,
    runAiMerge: (...args: unknown[]) => {
      const impl = testState.runAiMerge;
      if (!impl) throw new Error("Test did not install a runAiMerge implementation");
      return impl(...args);
    },
  };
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
      getTriggerStore: vi.fn(),
      getTriggerScheduler: vi.fn(),
      getPluginRunner: vi.fn(() => undefined),
    };
  }),
}));

import { ProjectEngine } from "../project-engine.js";

/** The measured error, byte for byte, as RUFU-535's task row still carries it. */
const MEASURED_GIT_FAILURE = "Command failed: git rev-parse --verify fusion/rufu-1112\nfatal: Needed a single revision\n";

/** Squash the card's branch onto the integration branch with structural attribution, as a land does. */
function squashToMainWithAttribution(repoDir: string, branch: string, taskId: string): string {
  execFileSync("git", ["merge", "--squash", branch], { cwd: repoDir, stdio: ["pipe", "pipe", "pipe"] });
  execFileSync("git", ["commit", "-m", `fix(${taskId}): delivered work`, "-m", `Fusion-Task-Id: ${taskId}`], {
    cwd: repoDir,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf-8" }).trim();
}

describe("delivered card: the landing lane never names a branch finalization deleted", () => {
  it("answers branch absence as a vanished-ref refusal, not as a raw git command failure (AC2)", async () => {
    const harness = createLandHarness();
    try {
      const taskId = "RUFU-1112";
      const branch = taskBranch(taskId);
      prepareCardBranch(harness.repoDir, taskId, "landed.txt");
      squashToMainWithAttribution(harness.repoDir, branch, taskId);
      // Finalization's own cleanup: the branch is gone, the delivery remains.
      execFileSync("git", ["branch", "-D", branch], { cwd: harness.repoDir, stdio: ["pipe", "pipe", "pipe"] });

      harness.register(makeLandTask(taskId, "landed.txt"));

      const failure = await landOneRepo(harness.repoDir, branch, "main", harness.landContext(taskId))
        .then(() => null)
        .catch((error: unknown) => error as Error);

      expect(failure, "a landing on a deleted branch must still refuse").toBeInstanceOf(Error);
      /*
      The measured symptom is the RAW git sentence leaving the lane. It is what let the pump's generic
      arm verdict a delivered card, so the contract is that this frame names the vanished ref itself
      and never forwards git's wording.
      */
      expect(failure!.message).not.toMatch(/Command failed|Needed a single revision/);
      expect(failure!.name).toBe(MERGE_SOURCE_BRANCH_VANISHED);
      expect(failure!.message).toContain(branch);
      expect(failure!.message).toContain(taskId);
    } finally {
      harness.dispose();
    }
  }, 30_000);
});

// ── The pump writer ────────────────────────────────────────────────────────────

type Recorder = {
  store: TaskStore & EventEmitter;
  logs: string[];
  updates: Array<Record<string, unknown>>;
  audits: Array<{ mutationType: string; metadata?: Record<string, unknown> }>;
  /** Flip the row to its delivered state, which is what a real finalization does mid-merge. */
  markMerged: () => void;
};

/*
A merge pass reads its own card more than once, and RUFU-1112's shape is a row that CHANGES during the
pass: admission sees it in review, finalization moves it to its complete column, and only then does the
failing read arrive. A double that answers every read with one frozen row therefore never reproduces the
defect, so the delivered row appears exactly when the merge has actually run.
*/
function createRecorder(readyTask: Task, deliveredTask: Task, rootDir: string): Recorder {
  const emitter = new EventEmitter();
  const logs: string[] = [];
  const updates: Array<Record<string, unknown>> = [];
  const audits: Recorder["audits"] = [];
  let merged = false;
  const store = Object.assign(emitter, {
    getSettings: vi.fn(async () => ({ autoMerge: true, autoResolveConflicts: true, globalPause: false, enginePaused: false } as Settings)),
    listTasks: vi.fn(async () => [readyTask, deliveredTask]),
    getTask: vi.fn(async () => (merged ? deliveredTask : readyTask)),
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => {
      updates.push(patch as Record<string, unknown>);
      Object.assign(readyTask, patch);
      Object.assign(deliveredTask, patch);
      return deliveredTask;
    }),
    addTaskComment: vi.fn(async () => undefined),
    moveTask: vi.fn(async () => undefined),
    logEntry: vi.fn(async (_id: string, message: string) => { logs.push(message); }),
    logEntryOnce: vi.fn(async (_id: string, message: string) => { logs.push(message); return true; }),
    getActiveMergingTask: vi.fn(() => null),
    getRootDir: () => rootDir,
    getProjectId: () => "proj_test",
    getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),
    recordRunAuditEvent: vi.fn(async (input: { mutationType: string; metadata?: Record<string, unknown> }) => {
      audits.push({ mutationType: input.mutationType, metadata: input.metadata });
    }),
    createTask: vi.fn(),
    updateSettings: vi.fn(async () => ({})),
    mergeTask: vi.fn(async () => undefined),
    walCheckpoint: () => ({ busy: 0, log: 0, checkpointed: 0 }),
    clearStaleExecutionStartBranchReferences: () => [],
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
  }) as unknown as TaskStore & EventEmitter;
  return { store, logs, updates, audits, markMerged: () => { merged = true; } };
}

/** Drive one pass of the merge pump's drain, the same private seam the sibling real-git suite uses. */
async function runMergeCycle(engine: ProjectEngine, taskId: string): Promise<void> {
  const internals = engine as unknown as { mergeQueue: string[]; mergeActive: Set<string>; drainMergeQueue: () => Promise<void> };
  internals.mergeActive.add(taskId);
  internals.mergeQueue.push(taskId);
  await internals.drainMergeQueue();
}

function makePumpTask(overrides: Partial<Task>): Task {
  return {
    id: "RUFU-1112",
    title: "Delivered card must not read as failed",
    description: "d",
    column: "in-review",
    status: null,
    error: null,
    branch: "fusion/rufu-1112",
    baseBranch: "main",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    comments: [],
    steeringComments: [],
    enabledWorkflowSteps: [],
    modifiedFiles: ["landed.txt"],
    createdAt: new Date("2026-01-01T00:00:00.000Z").toISOString(),
    updatedAt: new Date("2026-01-01T00:00:00.000Z").toISOString(),
    ...overrides,
  } as unknown as Task;
}

function createPump(store: TaskStore & EventEmitter): ProjectEngine {
  testState.currentStore = store;
  return new ProjectEngine(
    { projectId: "proj_test", workingDirectory: store.getRootDir!(), isolationMode: "in-process", maxConcurrent: 1, maxWorktrees: 1 },
    {} as never,
    { skipNotifier: true },
  );
}

describe("pump writer: a merge-lane error cannot verdict a card whose delivery is proven", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testState.runAiMerge = null;
    testState.currentStore = null;
  });

  it("leaves a delivered card in its complete column with status null and error null (AC1)", async () => {
    const harness = createLandHarness();
    try {
      const branch = taskBranch("RUFU-1112");
      prepareCardBranch(harness.repoDir, "RUFU-1112", "landed.txt");
      squashToMainWithAttribution(harness.repoDir, branch, "RUFU-1112");
      execFileSync("git", ["branch", "-D", branch], { cwd: harness.repoDir, stdio: ["pipe", "pipe", "pipe"] });

      const delivered = makePumpTask({ column: "done" });
      const recorder = createRecorder(makePumpTask({}), delivered, harness.repoDir);
      testState.runAiMerge = vi.fn(async () => { recorder.markMerged(); throw new Error(MEASURED_GIT_FAILURE); });

      await runMergeCycle(createPump(recorder.store), delivered.id);

      expect(delivered.column).toBe("done");
      expect(delivered.status ?? null).toBeNull();
      expect(delivered.error ?? null).toBeNull();
      expect(recorder.logs.some((line) => line.includes("Auto-merge failed with a non-conflict error and stopped retrying"))).toBe(false);
      expect(recorder.logs.some((line) => line.includes("that failure was NOT recorded"))).toBe(true);
      const withheld = recorder.audits.filter((row) => row.mutationType === "merge:landed-ref-verdict-withheld");
      expect(withheld).toHaveLength(1);
      expect(withheld[0]!.metadata).toMatchObject({ taskId: "RUFU-1112", branchPresence: "absent", landedEvidence: "owned-commit", column: "done" });
      // A withheld verdict is not a completion claim: no lane move was ever attempted.
      expect(recorder.store.moveTask).not.toHaveBeenCalled();
    } finally {
      harness.dispose();
    }
  }, 30_000);

  it("still writes the unchanged failure for a card whose work is NOT on the integration branch (AC3)", async () => {
    const harness = createLandHarness();
    try {
      // Nothing on the integration branch is attributed to this card and its branch does not exist:
      // the `no-changes-finalized` shape, which is an absence of comparison, not a delivery proof.

      const delivered = makePumpTask({ column: "done" });
      const recorder = createRecorder(makePumpTask({}), delivered, harness.repoDir);
      testState.runAiMerge = vi.fn(async () => { recorder.markMerged(); throw new Error(MEASURED_GIT_FAILURE); });

      await runMergeCycle(createPump(recorder.store), delivered.id);

      expect(delivered.status).toBe("failed");
      expect(delivered.error).toBe(MEASURED_GIT_FAILURE);
      expect(recorder.logs.some((line) => line.includes(`Auto-merge failed with a non-conflict error and stopped retrying: ${MEASURED_GIT_FAILURE}`))).toBe(true);
      expect(recorder.audits.some((row) => row.mutationType === "merge:landed-ref-verdict-withheld")).toBe(false);
    } finally {
      harness.dispose();
    }
  }, 30_000);

  it("still writes the failure when the branch is PRESENT, so no post-merge error is ever forgiven", async () => {
    const harness = createLandHarness();
    try {
      const branch = taskBranch("RUFU-1112");
      prepareCardBranch(harness.repoDir, "RUFU-1112", "landed.txt");
      squashToMainWithAttribution(harness.repoDir, branch, "RUFU-1112");
      // The delivery is proven AND the branch still exists: this is not the vanished-ref shape, and a
      // guard that cleared here would clear every error a finalized card's second pass ever produces.
      const delivered = makePumpTask({ column: "done" });
      const recorder = createRecorder(makePumpTask({}), delivered, harness.repoDir);
      testState.runAiMerge = vi.fn(async () => { recorder.markMerged(); throw new Error(MEASURED_GIT_FAILURE); });

      await runMergeCycle(createPump(recorder.store), delivered.id);

      expect(delivered.status).toBe("failed");
      expect(delivered.error).toBe(MEASURED_GIT_FAILURE);
      expect(gitIn(harness.repoDir, "branch", "--list", branch)).toContain(branch);
    } finally {
      harness.dispose();
    }
  }, 30_000);
});
