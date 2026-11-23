/**
 * RUFU-945 — a required post-merge gate that REFUSED TO RUN must not be reported as a gate that FAILED.
 *
 * RUFU-375's code contract says an unresolved `postMergeCiRepo` refuses dispatch as a NAMED NOT-RUN CAUSE
 * (`skipped` + `notRunReason: "ci-repository-unresolved"`), never as a verification failure. Core then
 * decided, at RUFU-375's Code Review finding P0, that such a row is "a gate that REFUSED TO RUN, not a gate
 * that reported", and judges it on the same ladder as a row that was never written
 * (`isNotRunPostMergeEvidence`). The graph executor was the last consumer still re-deriving a stricter
 * private answer: its required-post-merge arithmetic demands an APPROVE verdict from a gate that never ran,
 * so the durable row's own honest status was overridden in the disposition.
 *
 * Measured wreckage (read-only, from the board):
 *   - RUFU-348's durable row: `status:"skipped"`, `notRunReason:"ci-repository-unresolved"`, no verdict, no
 *     `bypassedBy`, no `remediationArchivedAt` — while its History carried
 *     `[post-merge] Workflow step failed: Post-merge verification`.
 *   - RUFU-705, a fresh sighting on the day this task ran: `Workflow node 'post-merge-verification-step'
 *     did not run: CI repository not configured` at 2026-11-23T03:11:57Z, followed by
 *     `[post-merge] Workflow step failed: Post-merge verification` at 03:12:05Z.
 *
 * Every case drives the REAL `WorkflowGraphExecutor` over a built-in-shaped IR and dispatches the gate's
 * template step through the REAL `runGraphCustomNode` seam. RUFU-375's own round-trip test assembled the
 * `skipped` row by hand and so never exercised the executor that turns that row into a failure — which is
 * how this defect survived the change that was written to prevent it.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  POST_MERGE_CI_REPOSITORY_REFUSAL_PREFIX,
  POST_MERGE_VERIFICATION_GROUP_ID,
  isNotRunPostMergeEvidence,
  postMergeOptionalGroupNode,
  postMergeVerificationOptionalGroupNode,
  type Settings,
  type TaskDetail,
  type WorkflowIr,
  type WorkflowIrNode,
  type WorkflowStepResult,
} from "@fusion/core";

import { runGraphCustomNode } from "../executor/run-graph-custom-node.js";
import { createWorkflowColumnBoundary } from "../workflows/workflow-column-boundary.js";
import type { WorkflowColumnBoundary } from "../workflows/workflow-column-boundary.js";
import { WorkflowGraphExecutor } from "../workflows/workflow-graph-executor.js";

const GATE_NODE_ID = POST_MERGE_VERIFICATION_GROUP_ID;
const GATE_STEP_ID = `${POST_MERGE_VERIFICATION_GROUP_ID}-step`;
/** The exact History strings. Both are asserted so neither can pass for the wrong reason. */
const NOT_EXECUTED_LINE = "[post-merge] Workflow step not executed: Post-merge verification";
const FAILED_LINE = "[post-merge] Workflow step failed: Post-merge verification";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** The built-in coding shape around its post-merge gate: start → execute → merge seam → gate → end. */
function builtinShapedIr(gateNode: WorkflowIrNode): WorkflowIr {
  return {
    version: "v2",
    name: "builtin:coding-shaped",
    columns: [
      { id: "work", name: "Work", traits: [{ trait: "wip" }] },
      { id: "review", name: "Review", traits: [{ trait: "human-review" }, { trait: "merge-blocker" }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
    nodes: [
      { id: "start", kind: "start", column: "work" },
      { id: "execute", kind: "prompt", column: "work", config: { prompt: "implement" } },
      { id: "merge-attempt", kind: "merge-attempt", column: "review", config: { capability: "task-merge" } },
      gateNode,
      { id: "end", kind: "end", column: "done" },
    ],
    edges: [
      { from: "start", to: "execute" },
      { from: "execute", to: "merge-attempt", condition: "success" },
      { from: "merge-attempt", to: "end", condition: "success" },
      { from: "merge-attempt", to: GATE_NODE_ID, condition: "success" },
      { from: GATE_NODE_ID, to: "end", condition: "success" },
    ],
  } as unknown as WorkflowIr;
}

/**
 * The built-in gate as `postMergeVerificationOptionalGroupNode()` authors it: `gateMode: "gate"`,
 * `defaultOn: true`, `requiresCiRepository: true`, and a prompt carrying the `{{ciRepo}}` token. With no
 * `postMergeCiRepo` in the settings handed to the run, the dispatch seam refuses — the production shape
 * RUFU-348 and RUFU-705 measured.
 */
function builtinGateNode(column = "review"): WorkflowIrNode {
  return postMergeVerificationOptionalGroupNode(column);
}

/**
 * The same required gate with a token-free prompt — a contract materialized to a non-GitHub reporter, or an
 * edited gate. RUFU-375 pinned that the refusal trigger is the TOKEN, not the flag, so this node dispatches
 * a real session and is the fixture for "the gate actually ran and reported".
 */
function runningGateNode(column = "review"): WorkflowIrNode {
  return postMergeOptionalGroupNode({
    id: GATE_NODE_ID,
    name: "Post-merge verification",
    column,
    prompt: "Verify the integrated result against this board's own reporter.",
    gateMode: "gate",
    defaultOn: true,
    requiresCiRepository: true,
  });
}

/** A merged card sitting in review with the built-in gate enabled, as the real cards look at this hop. */
function taskInReview(): TaskDetail {
  return {
    id: "RUFU-945",
    title: "Post-merge gate reports its not-run cause as a failure",
    column: "review",
    steps: [],
    currentStep: 0,
    enabledWorkflowSteps: [GATE_NODE_ID],
    workflowStepResults: [],
    status: null,
    paused: false,
    userPaused: false,
  } as TaskDetail;
}

/**
 * The session spy is what makes a not-run claim real rather than cosmetic: `executeWorkflowStep` is the seam
 * that creates the reviewer session, so a run that never touched it cannot be a verification that ran and
 * disapproved.
 */
function createHarness(root: string, row: TaskDetail, sessionResult: () => { success: boolean; output: string; verdict?: string }) {
  const store = {
    getTask: vi.fn(async () => row),
    logEntry: vi.fn(async () => undefined),
    updateTask: vi.fn(async (_id: string, patch: Partial<TaskDetail>) => Object.assign(row, patch)),
  };
  return {
    store,
    rootDir: root,
    workspaceConfig: undefined as { repos: string[] } | undefined,
    options: {},
    graphUnattendedRuns: new Set<string>(),
    getRunContextFor: () => undefined,
    adoptColumnAgentForNode: vi.fn(async () => undefined),
    buildInjectedRuntimeEnv: vi.fn(async () => ({ env: {}, pathEntryCount: 0, injectedKeyCount: 0 })),
    ensureGraphCustomNodeWorktree: vi.fn(async (current: TaskDetail) => current),
    executeScriptWorkflowStep: vi.fn(async () => ({ success: true, output: "APPROVE", verdict: "APPROVE" })),
    executeWorkflowStep: vi.fn(async () => sessionResult()),
    pauseForCliApproval: vi.fn(),
    resolveWorkflowInputMarkerForGraphNode: vi.fn(async () => undefined),
    runAwaitInputNode: vi.fn(),
    runCliAgentNode: vi.fn(),
    runRawCliCommand: vi.fn(),
  };
}

/**
 * The step-result writer. `stampTerminal` gives the harness a durable row whose shape a real store produced
 * (an FN-7720 operator waiver, an FN-295 collateral archive, a retained verdict) and `refuseTerminal` a
 * fenced terminal write. The executor reads its disposition off `persistedResult`, so the row returned here
 * IS the input every preservation case below names.
 */
function createRecorder(options: {
  stampTerminal?: (row: WorkflowStepResult) => WorkflowStepResult;
  refuseTerminal?: boolean;
} = {}) {
  const rows: WorkflowStepResult[] = [];
  const record = async (_taskId: string, result: WorkflowStepResult) => {
    if (result.status === "pending") {
      return { scopeCurrent: true, persisted: true, disposition: "applied" as const, persistedResult: result };
    }
    if (options.refuseTerminal) {
      return { scopeCurrent: true, persisted: false, disposition: "fence-refused" as const };
    }
    const terminal = options.stampTerminal ? options.stampTerminal(result) : result;
    rows.push(terminal);
    return { scopeCurrent: true, persisted: true, disposition: "applied" as const, persistedResult: terminal };
  };
  return { rows, record };
}

interface RunOptions {
  /** Settings handed to the graph AND to the dispatch seam. Never carries `postMergeCiRepo`. */
  settings?: Settings;
  /** The post-merge gate node. Defaults to the built-in's own authored gate. */
  gateNode?: WorkflowIrNode;
  /** Shape the durable terminal row the store hands back to the executor. */
  stampTerminal?: (row: WorkflowStepResult) => WorkflowStepResult;
  /** Refuse the terminal write the way a stale continuation/scope fence does. */
  refuseTerminal?: boolean;
  /** What the reviewer session returns, for the cases where a session really runs. */
  sessionResult?: () => { success: boolean; output: string; verdict?: string };
}

async function runPostMergeGate(options: RunOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "fusion-rufu945-"));
  roots.push(root);
  const task = taskInReview();
  const harness = createHarness(root, task, options.sessionResult ?? (() => ({ success: true, output: "APPROVE", verdict: "APPROVE" })));
  const ir = builtinShapedIr(options.gateNode ?? builtinGateNode());
  const moves: string[] = [];
  const enteredNodeIds: string[] = [];
  const boundary = createWorkflowColumnBoundary({
    taskId: task.id,
    workflowId: "builtin:coding",
    ir,
    initialColumn: "review",
    moveTask: async (toColumn) => { moves.push(toColumn); },
  });
  // Spied so the deferred Done hop is observable: `onNodeEntry` is the call that performs it.
  const spiedBoundary: WorkflowColumnBoundary = {
    ...boundary,
    onNodeEntry: async (node) => {
      enteredNodeIds.push(node.id);
      return await boundary.onNodeEntry(node);
    },
  };
  const logs: Array<{ summary: string; detail?: string }> = [];
  const recorder = createRecorder({
    ...(options.stampTerminal ? { stampTerminal: options.stampTerminal } : {}),
    ...(options.refuseTerminal ? { refuseTerminal: true } : {}),
  });
  const executor = new WorkflowGraphExecutor({
    handlers: {
      // The real dispatch seam, so the not-run cause is produced by the production refusal branch and a
      // reported verdict is produced by the production session branch.
      prompt: async (node, context) => node.id === GATE_STEP_ID
        ? runGraphCustomNode(
          harness as never,
          node as never,
          task,
          (options.settings ?? {}) as Settings,
          undefined,
          context as unknown as Record<string, unknown>,
        )
        : { outcome: "success" as const },
    },
    recordWorkflowStepResult: recorder.record,
    logTaskEntry: (summary: string, detail?: string) => logs.push({ summary, detail }),
    columnBoundary: spiedBoundary,
  });

  const result = await executor.run(task, (options.settings ?? {}) as Settings, ir);
  return {
    result,
    logs,
    summaries: logs.map((entry) => entry.summary),
    moves,
    enteredNodeIds,
    currentColumn: () => boundary.currentColumn(),
    rows: recorder.rows,
    harness,
  };
}

describe("required post-merge gate reports an honest not-run cause instead of a failure (RUFU-945)", () => {
  it("routes the disposition through the canonical core predicate: the card says NOT EXECUTED, not FAILED", async () => {
    const { result, logs, summaries, harness, rows } = await runPostMergeGate();

    // The honest branch core's own predicate describes, reached through a real graph run.
    expect(summaries).toContain(NOT_EXECUTED_LINE);
    // It cannot be passing by accident: the failure string is named absent, and the detail carries the
    // NAMED cause plus the refusal sentence the dispatch seam authored.
    expect(summaries).not.toContain(FAILED_LINE);
    const notExecuted = logs.find((entry) => entry.summary === NOT_EXECUTED_LINE);

    // The detail is the same shape the standalone node recorder writes: the fixed cause, then the refusal
    // sentence the dispatch seam authored.
    expect(String(notExecuted?.detail).startsWith("ci-repository-unresolved")).toBe(true);
    expect(String(notExecuted?.detail).includes(POST_MERGE_CI_REPOSITORY_REFUSAL_PREFIX)).toBe(true);

    // No graph failure was manufactured out of a row that never reported. This is the assertion that was
    // red before the fix: the executor wrote failure + `gate-result-not-approved` here.
    expect(result.context[`node:${GATE_NODE_ID}:outcome`]).toBe("success");
    expect(result.context[`node:${GATE_NODE_ID}:value`]).not.toBe("gate-result-not-approved");

    // The durable row stays exactly what RUFU-375 promised and core already classifies.
    const terminalRow = rows.find((row) => row.status !== "pending");
    expect(terminalRow).toMatchObject({
      workflowStepId: GATE_NODE_ID,
      phase: "post-merge",
      status: "skipped",
      notRunReason: "ci-repository-unresolved",
    });
    expect(terminalRow?.verdict).toBeUndefined();
    expect(isNotRunPostMergeEvidence(terminalRow as WorkflowStepResult)).toBe(true);

    // Nothing ran: no reviewer session was created, so no tokens were spent on an unanswerable question.
    expect(harness.executeWorkflowStep).not.toHaveBeenCalled();
  });

  it("does not spend the deferred Done crossing on a gate that never reported", async () => {
    // The pre-RUFU-349 authoring shape, where the gate node names the complete column and the deferred
    // hop is the only thing that could move the card. The honest absence must not authorize it.
    const { moves, enteredNodeIds, currentColumn } = await runPostMergeGate({ gateNode: builtinGateNode("done") });

    expect(enteredNodeIds).not.toContain(GATE_NODE_ID);
    expect(moves).not.toContain("done");
    expect(currentColumn()).toBe("review");
  });

  /*
  FNXC:PostMergeNotRunDisposition 2026-11-23-06:29 (RUFU-945):
  The preservation half: each case is byte-identical before and after the fix, and each is one of the
  launderings that would have happened had the exclusion been written as `status === "skipped"` instead of
  routed through core's predicate.
  */
  describe("preserved blocking dispositions", () => {
    it("keeps a genuine post-merge REVISE failing the run and out of Done", async () => {
      const { result, summaries, moves, enteredNodeIds, harness } = await runPostMergeGate({
        gateNode: runningGateNode(),
        sessionResult: () => ({ success: false, output: "The landed run is missing its timing artifact.", verdict: "REVISE" }),
      });

      // The gate really ran this time, and its authored disapproval keeps its blocking route.
      expect(harness.executeWorkflowStep).toHaveBeenCalledTimes(1);
      expect(result.context[`node:${GATE_NODE_ID}:outcome`]).toBe("failure");
      expect(result.context[`node:${GATE_NODE_ID}:value`]).toBe("REVISE");
      expect(enteredNodeIds).not.toContain(GATE_NODE_ID);
      expect(moves).not.toContain("done");
      expect(summaries).not.toContain(NOT_EXECUTED_LINE);
    });

    it("keeps a genuine post-merge hard failure failing the run", async () => {
      const { result, summaries, harness } = await runPostMergeGate({
        gateNode: runningGateNode(),
        sessionResult: () => ({ success: false, output: "The verification session died mid-run." }),
      });

      expect(harness.executeWorkflowStep).toHaveBeenCalledTimes(1);
      expect(result.context[`node:${GATE_NODE_ID}:outcome`]).toBe("failure");
      expect(summaries).toContain(FAILED_LINE);
      expect(summaries).not.toContain(NOT_EXECUTED_LINE);
    });

    it("keeps an operator-waived not-run row as the audited veto it is, never a re-runnable absence", async () => {
      // The store hands back the row an operator already waived (FN-7720 stamps `bypassedBy`). Core's
      // predicate refuses to call that a not-run carrier, so the gate's missing approval still blocks.
      const { result, rows } = await runPostMergeGate({
        stampTerminal: (row) => ({ ...row, bypassedBy: "operator-principal", bypassedAt: "2026-11-23T03:00:00.000Z" }),
      });

      expect(isNotRunPostMergeEvidence(rows[0]!)).toBe(false);
      expect(result.context[`node:${GATE_NODE_ID}:outcome`]).toBe("failure");
      expect(result.context[`node:${GATE_NODE_ID}:value`]).toBe("gate-result-not-approved");
    });

    it("keeps an FN-295 collateral-archive carrier blocking, because its remedy is a restore, not a re-seed", async () => {
      const { result, rows } = await runPostMergeGate({
        stampTerminal: (row) => ({ ...row, remediationArchivedAt: "2026-11-22T03:00:00.000Z" }),
      });

      expect(isNotRunPostMergeEvidence(rows[0]!)).toBe(false);
      expect(result.context[`node:${GATE_NODE_ID}:outcome`]).toBe("failure");
      expect(result.context[`node:${GATE_NODE_ID}:value`]).toBe("gate-result-not-approved");
    });

    it("keeps a skipped row that did author a verdict reported, so its own status still answers for it", async () => {
      // A row that both authored a verdict and named a not-run cause is a report — core's `verdict`
      // exclusion. It is also not `passed`, so the status clause keeps the veto. This is the case that
      // proves the exclusion is not `status === "skipped"`.
      const { result, rows } = await runPostMergeGate({
        stampTerminal: (row) => ({ ...row, verdict: "APPROVE_WITH_NOTES" as const }),
      });

      expect(isNotRunPostMergeEvidence(rows[0]!)).toBe(false);
      expect(result.context[`node:${GATE_NODE_ID}:outcome`]).toBe("failure");
      expect(result.context[`node:${GATE_NODE_ID}:value`]).toBe("gate-result-not-approved");
    });

    it("keeps a refused terminal persistence fence blocking even for an honest not-run carrier", async () => {
      const { result } = await runPostMergeGate({ refuseTerminal: true });

      // A persistence blocker is a different fact from a missing approval and stays exactly where it is.
      expect(result.context[`node:${GATE_NODE_ID}:outcome`]).toBe("failure");
      expect(result.context[`node:${GATE_NODE_ID}:value`]).toBe("gate-persistence-unavailable");
    });
  });
});
