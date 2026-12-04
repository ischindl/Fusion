import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  PreMergeStepsNotRunError,
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
  findUnrunRequiredPreMergeStepIds,
  MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON,
  type Settings,
  type Task,
  type TaskStore,
} from "@fusion/core";

/*
FNXC:OwnerlessDeferralEscalation 2026-12-04-07:30 (RUFU-499):
The filed symptom: a card in review whose required pre-merge gate has ZERO result rows and whose
automatic re-seed recovery is spent was deferred forever by the merge door - no status, no mergeRetries,
no notification, no owner. Measured on RUFU-452: ~29 h with nothing but a card line per pass.

These cases pin BOTH halves of the contract, because the two failure directions are different defects:
- the escalation MUST fire on the one shape the seed lane has provably stopped serving (a spent
  continuation-hold ledger + an abandoned holder), converting the ownerless `status: null` deferral into
  the parked class `classifyUnrunGatePark` / `isRecoverableUnrunGatePark` already admit;
- the escalation MUST NOT fire on any other shape, above all the not-yet shape FN-9191 exists to protect
  (a card whose gate simply has not reported yet, or whose holder is a living claim). Writing
  `status:"failed"` there is the FN-9191 poison: every later merge, including the graph's own merge node,
  dies on "task is marked 'failed'".
*/

const testState = vi.hoisted(() => ({
  currentStore: null as unknown as Record<string, unknown> | null,
  runAiMerge: vi.fn(),
}));

vi.mock("../merger.js", () => ({
  sweepStaleAutostashes: vi.fn(async () => undefined),
  VerificationError: class extends Error {},
}));

// The dispatch's error handler does `err instanceof WorkspaceRepoLandBusyError` on every merge error, so
// the real module stays loaded and only `runAiMerge` is faked (the merge-error-recovery harness shape).
vi.mock("../merge/merger-ai.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../merge/merger-ai.js")>();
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
import {
  CONTINUATION_HOLD_BUDGET_EXHAUSTED_PREFIX,
  MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS,
  buildContinuationHoldBudgetExhaustedError,
  classifyUnrunGatePark,
  continuationHoldGateRerunLogMarker,
  evaluateUnrunGateHoldExhaustion,
  isRecoverableUnrunGatePark,
} from "../merge/pre-merge-gate-reseed.js";
import { surfaceUnrunGateDeferral } from "../merge/unrun-gate-deferral-escalation.js";

const TASK_ID = "RUFU-452";
const GATE_ID = "plan-review";
const REQUIRED_PRE_MERGE_GATES = new Set<string>([GATE_ID, "code-review"]);

// The predicate's patience floor is measured against `Date.now()`, so the fixture clocks ride the real
// clock as well: a fixed historical stamp makes a "fresh" lease read as long expired and a stale row
// read as merely old.
const NOW = Date.now();
const longAgo = new Date(NOW - 2 * 60 * 60_000).toISOString();

type LogLine = { action?: string; outcome?: string };

/** One strike line as `recordContinuationHoldRefusal` writes it, for one distinct abandoned holder. */
function strikeLine(holderKey: string, gateId = GATE_ID): LogLine {
  return {
    action: `${continuationHoldGateRerunLogMarker(gateId)} holder '${holderKey}' hold 1 of ${MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS}: the holder was unowned`,
  };
}

/** The row RUFU-490 measured and bounded: `runnable`, every ownership field NULL, clock gone stale. */
function abandonedHolder(overrides: Record<string, unknown> = {}) {
  return {
    id: "wi-abandoned",
    runId: "run-1",
    taskId: TASK_ID,
    nodeId: "step-execute",
    state: "runnable",
    leaseOwner: null,
    leaseExpiresAt: null,
    waitReason: null,
    retryAfter: null,
    deferredSince: null,
    updatedAt: longAgo,
    createdAt: longAgo,
    ...overrides,
  };
}

function makeTask(overrides: Record<string, unknown> = {}): Task {
  return {
    id: TASK_ID,
    title: "Count the gate budget from the durable row",
    column: "in-review",
    status: null,
    error: null,
    autoMerge: true,
    mergeRetries: 0,
    steps: [],
    branch: `fusion/${TASK_ID.toLowerCase()}`,
    worktree: `/tmp/wt/${TASK_ID}`,
    updatedAt: longAgo,
    enabledWorkflowSteps: [GATE_ID, "code-review"],
    // Code Review reported; Plan Review has produced NO row at all - the never-ran shape.
    workflowStepResults: [
      {
        workflowStepId: "code-review",
        status: "passed",
        verdict: "APPROVE",
        phase: "pre-merge",
        startedAt: longAgo,
        completedAt: longAgo,
      },
    ],
    log: [strikeLine("wi-1"), strikeLine("wi-2"), strikeLine("wi-abandoned")],
    ...overrides,
  } as unknown as Task;
}

/**
 * Text of the block that starts at `marker` (brace-matched), or "" when the marker is absent.
 * Used by the call-site guard: an arm that stops escalating must be nameable, not inferred.
 */
function extractFollowingBlock(source: string, marker: string): string {
  const at = source.indexOf(marker);
  if (at === -1) return "";
  let depth = 0;
  for (let i = at + marker.length - 1; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(at, i + 1);
    }
  }
  return "";
}

function makeStore({
  task,
  tasks,
  workItems = [abandonedHolder()],
}: {
  task: Task;
  tasks?: Task[];
  workItems?: Array<ReturnType<typeof abandonedHolder>>;
}) {
  // A row SEQUENCE mirrors the real drain: the queue-admission read and the later door-side read are
  // different moments, which is how a card whose gate row vanished between them reaches the typed door
  // with a refusal the admission could not see (FN-9191's race shape). Reads after the sequence clamp to
  // its last row, as the production store always answers from the live row.
  const sequence = tasks ?? [task];
  let readIndex = 0;
  const liveTask = sequence[sequence.length - 1]!;
  const getTask = vi.fn(async () => sequence[Math.min(readIndex++, sequence.length - 1)] ?? null);
  const store = {
    getSettings: vi.fn(async () => ({
      autoMerge: true,
      autoResolveConflicts: true,
      globalPause: false,
      enginePaused: false,
      pollIntervalMs: 15_000,
      baseBranch: "main",
    } satisfies Settings)),
    listTasks: vi.fn(async () => [liveTask]),
    getTask,
    getProjectId: vi.fn(() => "proj_test"),
    // A builtin selection resolves from the in-code IR catalogue, so no definition read is needed.
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: [] })),
    getWorkflowDefinition: vi.fn(async () => undefined),
    getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),
    listWorkflowWorkItemsForTask: vi.fn(async () => workItems),
    updateTask: vi.fn(async () => undefined),
    updateTaskAtomic: vi.fn(async (_id: string, mutate: (current: Task) => Partial<Task> | null | Promise<Partial<Task> | null>) => {
      const patch = await mutate(liveTask);
      // Mirrors the real store: a null patch is NOT a write.
      if (!patch) return liveTask;
      Object.assign(liveTask, patch);
      return liveTask;
    }),
    addTaskComment: vi.fn(async () => undefined),
    moveTask: vi.fn(async () => liveTask),
    moveTaskIf: vi.fn(async () => ({ moved: false, task: liveTask })),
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

/** Drive one merge-door pass whose merge itself refuses with the not-run error. */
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

function logLines(store: ReturnType<typeof makeStore>, outcome: string): string[] {
  return store.logEntryOnce.mock.calls
    .map(([, input]) => input as { action?: string; outcome?: string })
    .filter((input) => input.outcome === outcome)
    .map((input) => String(input.action ?? ""));
}

beforeEach(() => {
  vi.useRealTimers();
  testState.runAiMerge.mockReset();
  testState.runAiMerge.mockRejectedValue(new PreMergeStepsNotRunError(TASK_ID));
});

describe("unrun-gate deferral escalation (RUFU-499)", () => {
  describe("through the merge door", () => {
    it("parks the card once the seed lane's own hold ledger is spent, in the class recovery already reads", async () => {
      const task = makeTask();
      const store = makeStore({ task });
      const engine = createEngine();

      await runDeferredMergePass(engine);

      // 1. The ownerless shape is gone: a status and an error an operator can see, act on, or bypass.
      expect(task.status).toBe("failed");
      expect(task.error).toBe(buildContinuationHoldBudgetExhaustedError());
      // The suffix is load-bearing: both recovery matchers read the blocker with `endsWith`.
      expect(String(task.error).startsWith(CONTINUATION_HOLD_BUDGET_EXHAUSTED_PREFIX)).toBe(true);
      expect(String(task.error).endsWith(PRE_MERGE_STEPS_NOT_RUN_BLOCKER)).toBe(true);

      // 2. The parked row is the shape the shipped repair lanes admit, so the withheld-repair notice
      //    (RUFU-318) and the operator bypass route can reach it without any new notification call.
      const parked = makeTask({ status: task.status, error: task.error });
      expect(classifyUnrunGatePark(parked, REQUIRED_PRE_MERGE_GATES)).toMatchObject({
        shape: "raw-blocker",
        missingGateIds: [GATE_ID],
      });
      expect(isRecoverableUnrunGatePark(parked)).toBe(true);

      // 3. The bounded History lines: one deferral line naming the gate, one exhaustion line.
      const deferralLines = logLines(store, "MergeDeferredPendingPreMergeSteps");
      expect(deferralLines).toHaveLength(1);
      expect(deferralLines[0]).toContain(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
      expect(deferralLines[0]).toContain(GATE_ID);
      const parkLines = logLines(store, "MergeDeferredPendingPreMergeStepsExhausted");
      expect(parkLines).toHaveLength(1);
      expect(parkLines[0]).toContain(GATE_ID);
      expect(parkLines[0]).toContain("wi-abandoned");

      // 4. Nothing else was touched: no merge-retry burn, no lane move, no operator comment, no
      //    merge-blocker `updateTask` write (the FN-9191 anti-poison assertion, kept at the new door).
      expect(store.updateTask).not.toHaveBeenCalled();
      expect(store.moveTask).not.toHaveBeenCalled();
      expect(store.addTaskComment).not.toHaveBeenCalled();
      expect((task as unknown as { mergeRetries?: number }).mergeRetries).toBe(0);
    });

    it("parks through the door form of the escalation, which resolves the gate set itself", async () => {
      /*
      The typed `PreMergeStepsNotRunError` door cannot be driven end-to-end through this harness without
      fabricating a dispatch the position proof would refuse, so the shared escalation is called with the
      door's own argument shape: NO `requiredPreMergeStepIds`, which forces the gate set to be resolved
      from the card's workflow inside the escalation. The parked result is identical to the
      queue-admission door's because it is the same module writing it; the call-site guard below is what
      proves the typed arm actually reaches it.
      */
      const task = makeTask();
      const store = makeStore({ task });

      await surfaceUnrunGateDeferral(store as unknown as TaskStore, TASK_ID);

      expect(task.status).toBe("failed");
      expect(String(task.error).endsWith(PRE_MERGE_STEPS_NOT_RUN_BLOCKER)).toBe(true);
      expect(logLines(store, "MergeDeferredPendingPreMergeSteps")[0]).toContain(GATE_ID);
      expect(logLines(store, "MergeDeferredPendingPreMergeStepsExhausted")).toHaveLength(1);
      expect(store.updateTask).not.toHaveBeenCalled();
      expect(store.moveTask).not.toHaveBeenCalled();
    });

    it("wires the escalation into BOTH doors that can raise the not-run refusal", async () => {
      /*
      Structural on purpose: the defect this card removes is a lane silently stopping to leave an owner.
      If either arm stops calling the escalation, every behavioral case above still passes - the
      queue-admission door keeps deferring, the typed door keeps its bounded line, and the card is
      ownerless again. What has to hold is about call sites, which is a legitimate code construct.
      */
      const source = readFileSync(new URL("../project-engine.ts", import.meta.url), "utf8");
      const arms: Record<string, string> = {
        "typed door": extractFollowingBlock(source, "if (err instanceof PreMergeStepsNotRunError) {"),
        "queue-admission door": extractFollowingBlock(source, "if (blocker === PRE_MERGE_STEPS_NOT_RUN_BLOCKER) {"),
      };
      for (const [label, body] of Object.entries(arms)) {
        expect(body, `${label}: the arm exists`).not.toBe("");
        expect(body, `${label}: reaches the one escalation`).toContain("surfaceUnrunGateDeferral(");
      }
    });

    it("leaves a card whose ledger is unspent deferred and merge-eligible (FN-9191 premise intact)", async () => {
      const task = makeTask({ log: [strikeLine("wi-1")] });
      const store = makeStore({ task });
      const engine = createEngine();

      await runDeferredMergePass(engine);

      expect(task.status).toBeNull();
      expect(task.error).toBeNull();
      expect(store.updateTask).not.toHaveBeenCalled();
      expect(store.updateTaskAtomic).not.toHaveBeenCalled();
      expect(logLines(store, "MergeDeferredPendingPreMergeStepsExhausted")).toHaveLength(0);
      // The operator still sees the wait, and the line still names the gate that is missing.
      expect(logLines(store, "MergeDeferredPendingPreMergeSteps")[0]).toContain(GATE_ID);
    });
  });

  describe("the exhaustion predicate", () => {
    const evaluate = async (task: Task, workItems?: Array<ReturnType<typeof abandonedHolder>>) =>
      evaluateUnrunGateHoldExhaustion(
        makeStore({ task, ...(workItems ? { workItems } : {}) }) as never,
        task,
        { requiredPreMergeStepIds: REQUIRED_PRE_MERGE_GATES },
      );

    it("is exhausted for the singular card whose holder is abandoned and whose strikes are spent", async () => {
      expect(await evaluate(makeTask())).toEqual({
        exhausted: true,
        gateId: GATE_ID,
        holderKey: "wi-abandoned",
        struckHolderCount: MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS,
      });
    });

    /*
    Each case below is a card some OTHER owner still serves, or a read that cannot answer. All of them
    must keep today's deferral: the escalation's authority is exactly the population the seed lane has
    stopped serving, and a park bought with a guess is the FN-9191 failure mode re-labelled.
    */
    it("refuses every shape that has another owner or no proof", async () => {
      const cases: Array<[string, Task, Array<ReturnType<typeof abandonedHolder>> | undefined, string]> = [
        ["workspace card", makeTask({ workspaceWorktrees: { "pkg/a": "/tmp/a" } }), undefined, "not-singular"],
        ["user-paused card", makeTask({ userPaused: true }), undefined, "operator-held"],
        ["soft-deleted card", makeTask({ deletedAt: longAgo }), undefined, "operator-held"],
        ["autoMerge:false card", makeTask({ autoMerge: false }), undefined, "operator-held"],
        ["re-route-budget park", makeTask({ paused: true, pausedReason: MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON }), undefined, "reroute-budget-parked"],
        ["paused card", makeTask({ paused: true, pausedReason: "branch-conflict-unrecoverable" }), undefined, "already-paused"],
        ["already-statused card", makeTask({ status: "queued" }), undefined, "already-statused"],
        ["merge-confirmed card", makeTask({ mergeDetails: { mergeConfirmed: true } }), undefined, "already-landed"],
        ["no active continuation (a pure race)", makeTask(), [], "no-holder"],
        ["holder with a live lease", makeTask(), [abandonedHolder({ leaseOwner: "executor:x", leaseExpiresAt: new Date(NOW + 60_000).toISOString() })], "holder-owned"],
        ["holder waiting on admission", makeTask(), [abandonedHolder({ waitReason: "capacity" })], "holder-owned"],
        ["holder on the retry ladder", makeTask(), [abandonedHolder({ retryAfter: new Date(NOW + 60_000).toISOString() })], "holder-owned"],
        ["holder still inside patience", makeTask(), [abandonedHolder({ updatedAt: new Date(NOW - 40_000).toISOString() })], "holder-owned"],
        ["holder state owned by another seam", makeTask(), [abandonedHolder({ state: "running", leaseOwner: "executor:x" })], "holder-owned"],
        ["ledger with an unreadable clock", makeTask(), [abandonedHolder({ updatedAt: "not-a-date", createdAt: "" })], "holder-owned"],
      ];
      for (const [label, task, workItems, expected] of cases) {
        const verdict = await evaluate(task, workItems);
        expect(verdict, label).toEqual({ exhausted: false, reason: expected });
      }
    });

    it("refuses when the door demands no gate, the gates all reported, or the ledger is unspent", async () => {
      const emptyRequired = await evaluateUnrunGateHoldExhaustion(makeStore({ task: makeTask() }) as never, makeTask(), {
        requiredPreMergeStepIds: new Set<string>(),
      });
      expect(emptyRequired).toEqual({ exhausted: false, reason: "no-required-gate" });

      const reported = makeTask({
        workflowStepResults: [
          ...(makeTask().workflowStepResults ?? []),
          { workflowStepId: GATE_ID, status: "passed", verdict: "APPROVE", phase: "pre-merge" },
        ],
      });
      expect(findUnrunRequiredPreMergeStepIds(reported, { requiredPreMergeStepIds: REQUIRED_PRE_MERGE_GATES })).toEqual([]);
      expect(await evaluate(reported)).toEqual({ exhausted: false, reason: "no-missing-gate" });

      expect(await evaluate(makeTask({ log: [] }))).toEqual({ exhausted: false, reason: "ledger-unspent" });
    });

    it("reports an unreadable ledger as unreadable instead of reading it as exhaustion", async () => {
      const task = makeTask();
      const store = makeStore({ task });
      store.listWorkflowWorkItemsForTask.mockRejectedValueOnce(new Error("db down"));
      expect(await evaluateUnrunGateHoldExhaustion(store as never, task, {
        requiredPreMergeStepIds: REQUIRED_PRE_MERGE_GATES,
      })).toEqual({ exhausted: false, reason: "unreadable" });

      const noReader = makeStore({ task });
      delete (noReader as Record<string, unknown>).listWorkflowWorkItemsForTask;
      expect(await evaluateUnrunGateHoldExhaustion(noReader as never, task, {
        requiredPreMergeStepIds: REQUIRED_PRE_MERGE_GATES,
      })).toEqual({ exhausted: false, reason: "unreadable" });
    });

    it("writes nothing while it decides", async () => {
      const task = makeTask();
      const store = makeStore({ task });
      await evaluateUnrunGateHoldExhaustion(store as never, task, { requiredPreMergeStepIds: REQUIRED_PRE_MERGE_GATES });
      expect(store.updateTask).not.toHaveBeenCalled();
      expect(store.updateTaskAtomic).not.toHaveBeenCalled();
      expect(store.logEntry).not.toHaveBeenCalled();
      expect(store.logEntryOnce).not.toHaveBeenCalled();
    });
  });
});
