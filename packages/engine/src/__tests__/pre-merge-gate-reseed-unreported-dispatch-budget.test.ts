import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { TaskLogEntry, Task, WorkflowStepResult, WorkflowWorkItem } from "@fusion/core";
import * as core from "@fusion/core";
import {
  MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES,
  OPERATOR_RESTART_HISTORY_LINE_PREFIX,
  PRE_MERGE_DISPATCH_DEATH_LAST_ERRORS,
  countUnreportedPreMergeGateDispatches,
  operatorRestartEpisodeFloorMs,
  preMergeGateReportInstantMs,
  rerouteUnrunPreMergeGateToReview,
  unreportedDispatchStopLine,
} from "../merge/pre-merge-gate-reseed.js";
import { POST_MERGE_DISPATCH_DEATH_LAST_ERRORS } from "../merge/post-merge-gate-reseed.js";

/*
FNXC:UnreportedDispatchBudget 2026-11-30-23:48 (RUFU-1258):
Acceptance suite for the pre-merge `missing target` re-seed bound. The shape it exists for is RUFU-1067:
one card, `code-review` with ZERO result rows, re-seed → dispatch death (`state=failed`,
`last_error=workflow-continuation-failed`, `attempt=0`) → the SAME History sentence, 14 times in three hours,
plus three lost planning slots an hour to `deferred-in-flight-leak`. RUFU-588's rolling window does not catch
it (a death every ~13 minutes never fills a 15-minute window), so the bound here is evidence-keyed: only the
dispatches this engine's own seed created, that died terminally, and after which the gate authored no report,
charge — and the operator's Restart is what resets the episode.

The ledger is the `workflow_work_items` rows the pass already holds plus the one memoised durable History read
RUFU-588's register introduced, so every test here also asserts the guard writes NOTHING durably and opens no
second durable read: a card in a loop must not turn its own bound into an append-only log.
*/

vi.mock("@fusion/core", async (importActual) => ({
  ...(await importActual<typeof import("@fusion/core")>()),
  resolveWorkflowIrForTask: vi.fn(),
  evaluatePreMergeApprovals: vi.fn(),
}));

const required = ["security-review", "code-review"];
const singular = { kind: "singular" as const, repoRoot: "/repo", baseRef: "main", headRef: "fusion/T-1" };
const T0 = Date.parse("2026-11-30T10:00:00.000Z");

/** One dispatch this engine's own seed created, in a chosen state, at a chosen instant. */
function workItem(overrides: Partial<WorkflowWorkItem> & { createdAt?: number }): WorkflowWorkItem {
  return {
    id: 1,
    runId: `T-1:unrun-pre-merge-gate-reseed:code-review:0`,
    kind: "task",
    taskId: "T-1",
    nodeId: "code-review",
    state: "failed",
    lastError: "workflow-continuation-failed",
    attempt: 0,
    createdAt: new Date(T0).toISOString(),
    ...overrides,
    ...(overrides.createdAt !== undefined
      ? { createdAt: new Date(overrides.createdAt).toISOString() }
      : {}),
  } as WorkflowWorkItem;
}

function death(atMs: number, index: number): WorkflowWorkItem {
  return workItem({ id: index + 1, createdAt: atMs });
}

/** The filed shape: N dispatch deaths of `code-review`, gate row still absent. */
function deaths(count: number, startAt = T0, gapMs = 60_000): WorkflowWorkItem[] {
  return Array.from({ length: count }, (_unused, index) => death(startAt + index * gapMs, index));
}

/** A gate row authored by the gate itself — a report. `verdict:null` is still a report. */
function gateRow(overrides: Partial<WorkflowStepResult>): WorkflowStepResult {
  return {
    workflowStepId: "code-review",
    workflowStepName: "Code Review",
    status: "failed",
    ...overrides,
  } as WorkflowStepResult;
}

/**
 * A review-lane failure on a card whose run has ALREADY advanced past the gate (else the lane returns
 * `not-in-review` first) and whose `code-review` gate is the `missing` target.
 */
function subject(overrides: Partial<Task> = {}): Task {
  return {
    id: "T-1",
    name: "Review loop",
    column: "done",
    status: "completed",
    workflowRun: { state: "ended", nodeId: "done" },
    workflowStepResults: [],
    log: [],
    ...overrides,
  } as unknown as Task;
}

function harness(items: WorkflowWorkItem[], durable: Record<string, unknown> = {}) {
  const fake = {
    getTask: vi.fn(async () => durable),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ id: "wf-1", name: "Workflow 1" })),
    listWorkflowWorkItemsForTask: vi.fn(async () => items),
    seedWorkspaceCodeReviewContinuationIfIdle: vi.fn(async () => ({ seeded: true })),
    updateTaskAtomic: vi.fn(async () => ({ ok: true as const, task: {} })),
    logEntry: vi.fn(async () => undefined),
    moveTask: vi.fn(async () => undefined),
  };
  return fake;
}

const reviewIr = {
  name: "Workflow 1",
  columns: [
    { id: "in-progress", name: "WIP", traits: [{ trait: "wip", config: {} }] },
    { id: "in-review", name: "Review", traits: [{ trait: "merge-blocker" }, { trait: "human-review" }] },
  ],
  nodes: [
    { id: "security-review", kind: "step-review", column: "in-review", config: {} },
    { id: "code-review", kind: "step-review", column: "in-review", config: {} },
  ],
};

/**
 * The seedable state this bound governs, stated as the two facts the lane reads: which gates still owe a
 * report, and the IR order that decides which one it aims at. Nothing here mocks the guard under test.
 */
function seedableVia(approvals: { workflowStepId: string; state: string }[]) {
  core.evaluatePreMergeApprovals.mockReturnValue(approvals);
  core.resolveWorkflowIrForTask.mockResolvedValue(reviewIr as never);
}

/** `security-review` approved, `code-review` has zero rows — the filed RUFU-1067 class. */
function missingCodeReview() {
  seedableVia([
    { workflowStepId: "security-review", state: "approved" },
    { workflowStepId: "code-review", state: "missing" },
  ]);
}

function run(fake: ReturnType<typeof harness>, task: Task = subject()) {
  return rerouteUnrunPreMergeGateToReview(fake as never, task, {
    requiredPreMergeStepIds: new Set(required),
    mergeContent: singular,
  });
}

describe("pre-merge unreported-dispatch budget: the charge's predicate", () => {
  it("does NOT charge work that is still in flight or was answered deliberately", () => {
    const rows: WorkflowWorkItem[] = [
      workItem({ id: 1, state: "runnable" }),
      workItem({ id: 2, state: "running" }),
      workItem({ id: 3, state: "held" }),
      workItem({ id: 4, state: "retrying" }),
      workItem({ id: 5, state: "succeeded", lastError: null }),
      workItem({ id: 6, state: "cancelled", lastError: null }),
      workItem({ id: 7, state: "manual-required" }),
      workItem({ id: 8, state: "exhausted" }),
      // A reclaim retires a dead row; it is not an attempt.
      workItem({ id: 9, state: "failed", lastError: "stale-running-continuation-reclaimed" }),
    ];
    expect(countUnreportedPreMergeGateDispatches(rows, "T-1", "code-review", 0)).toBe(0);
  });

  it("charges only the dispatch deaths this budget owns, and no others", () => {
    const rows: WorkflowWorkItem[] = [
      death(T0, 0),
      workItem({ id: 100, lastError: "workflow-continuation-dispatch-failed" }),
    ];
    expect(countUnreportedPreMergeGateDispatches(rows, "T-1", "code-review", 0)).toBe(2);
  });

  it("does NOT charge an unknown death, or a death from the direct-principal close family", () => {
    const rows: WorkflowWorkItem[] = [
      workItem({ id: 1, lastError: "some-new-internal-failure" }),
      // `workflow-graph-node-failed` is the direct-principal close — a different family, and a different card.
      workItem({ id: 2, lastError: "workflow-graph-node-failed" }),
      workItem({ id: 3, lastError: null }),
      workItem({ id: 4, lastError: "" }),
    ];
    expect(countUnreportedPreMergeGateDispatches(rows, "T-1", "code-review", 0)).toBe(0);
  });

  it("does NOT charge dispatches this budget does not own (graph family, restart-stage, foreign task/node/kind)", () => {
    const rows: WorkflowWorkItem[] = [
      workItem({ id: 1, runId: "T-1:wf-1:1" }),
      workItem({ id: 2, runId: "T-1:restart-stage:code-review:0" }),
      workItem({ id: 3, runId: "T-1:merge-retry:code-review:0" }),
      workItem({ id: 4, runId: "T-9:unrun-pre-merge-gate-reseed:code-review:0" }),
      workItem({ id: 5, nodeId: "done" }),
      workItem({ id: 6, kind: "agent" as never }),
    ];
    expect(countUnreportedPreMergeGateDispatches(rows, "T-1", "code-review", 0)).toBe(0);
  });

  it("charges the failed-no-verdict lane's own re-seed too: both lanes pay ONE budget, never 3 + 3", () => {
    const rows = [
      workItem({ id: 1, runId: "T-1:failed-no-verdict-pre-merge-gate-reseed:code-review:0" }),
      workItem({ id: 2, runId: "T-1:unrun-pre-merge-gate-reseed:code-review:1" }),
    ];
    expect(countUnreportedPreMergeGateDispatches(rows, "T-1", "code-review", 0)).toBe(2);
  });

  it("retires every debt the moment the gate reports — a row that answered is never re-billed", () => {
    // The report is the LATEST thing on the ledger, so all three earlier deaths predate it.
    const rows = deaths(3, T0);
    const reportTimeMs = T0 + 10 * 60_000;
    expect(countUnreportedPreMergeGateDispatches(rows, "T-1", "code-review", reportTimeMs)).toBe(0);
  });

  it("keeps charging deaths that came AFTER the last report (an earlier report is not a blanket waiver)", () => {
    const rows = [death(T0, 0), death(T0 + 20 * 60_000, 1), death(T0 + 30 * 60_000, 2)];
    const reportTimeMs = T0 + 10 * 60_000;
    expect(countUnreportedPreMergeGateDispatches(rows, "T-1", "code-review", reportTimeMs)).toBe(2);
  });

  it("reads the report instant off every surface a gate can report on, latest row wins", () => {
    expect(preMergeGateReportInstantMs([], "code-review")).toBe(0);
    expect(preMergeGateReportInstantMs(undefined, "code-review")).toBe(0);
    expect(preMergeGateReportInstantMs(
      [gateRow({ completedAt: new Date(T0).toISOString() })], "code-review")).toBe(T0);
    // A still-leased attempt proves life before it answers.
    expect(preMergeGateReportInstantMs(
      [gateRow({ status: "pending", startedAt: new Date(T0 + 5_000).toISOString() })], "code-review"))
      .toBe(T0 + 5_000);
    // A rolled-forward row keeps its own history: with the current row terminal, the newest prior attempt is
    // the report instant, and the row's own `startedAt` claims nothing once it has completed.
    expect(preMergeGateReportInstantMs([gateRow({
      status: "failed",
      startedAt: new Date(T0 + 9_000).toISOString(),
      priorAttempts: [{ completedAt: new Date(T0 + 7_000).toISOString() } as never],
    })], "code-review")).toBe(T0 + 7_000);
    // Only the LATEST row for the step counts (core's `latestResultForStep`, `.at(-1)`).
    expect(preMergeGateReportInstantMs([
      gateRow({ completedAt: new Date(T0).toISOString() }),
      gateRow({ status: "passed", completedAt: new Date(T0 + 4_000).toISOString() }),
    ], "code-review")).toBe(T0 + 4_000);
    // A different gate's report is not this gate's report.
    expect(preMergeGateReportInstantMs(
      [gateRow({ workflowStepId: "security-review", completedAt: new Date(T0).toISOString() })], "code-review"))
      .toBe(0);
  });

  it("charges each gate's own deaths, never another gate's", () => {
    const rows = [
      death(T0, 0),
      workItem({ id: 5, nodeId: "security-review", runId: "T-1:unrun-pre-merge-gate-reseed:security-review:0" }),
    ];
    expect(countUnreportedPreMergeGateDispatches(rows, "T-1", "code-review", 0)).toBe(1);
    expect(countUnreportedPreMergeGateDispatches(rows, "T-1", "security-review", 0)).toBe(1);
    // A death carrying the right run id but the wrong node is nobody's charge.
    expect(countUnreportedPreMergeGateDispatches(
      [workItem({ id: 6, nodeId: "done", runId: "T-1:unrun-pre-merge-gate-reseed:code-review:0" })],
      "T-1", "code-review", 0)).toBe(0);
  });

  it("leaves an unparseable createdAt uncharged instead of guessing", () => {
    const broken = { ...death(T0, 0), createdAt: "not-a-date" } as WorkflowWorkItem;
    expect(countUnreportedPreMergeGateDispatches([broken], "T-1", "code-review", 0)).toBe(0);
  });

  it("shares ONE death vocabulary with the post-merge arm that taught it", () => {
    // Both sides must read the same deaths; a one-file rename silently makes the same death invisible on one
    // side of the merge door, and that asymmetry is exactly what this card's predicate was imported to avoid.
    expect(PRE_MERGE_DISPATCH_DEATH_LAST_ERRORS).toEqual([...POST_MERGE_DISPATCH_DEATH_LAST_ERRORS]);
  });

  it("ungroups the episode at the operator's Restart line and only at that line", () => {
    const restartAt = T0 + 60 * 60_000;
    const log: TaskLogEntry[] = [
      { timestamp: new Date(T0).toISOString(), action: "[unreported-dispatch-budget] older noise" },
      { timestamp: new Date(restartAt).toISOString(), action: `${OPERATOR_RESTART_HISTORY_LINE_PREFIX}column=done)` },
      { timestamp: new Date(T0).toISOString(), action: "[unreported-dispatch-budget] written later, clock older" },
    ];
    expect(operatorRestartEpisodeFloorMs(log)).toBe(restartAt);
    expect(operatorRestartEpisodeFloorMs([])).toBe(0);
    expect(operatorRestartEpisodeFloorMs([
      { timestamp: new Date(T0).toISOString(), action: "retry-requested: dashboard" },
    ])).toBe(0);
    // The floor genuinely uncharges: rows at the same instants, one episode vs the next.
    const rows = deaths(2, T0 - 1_000);
    expect(countUnreportedPreMergeGateDispatches(rows, "T-1", "code-review", 0, 0)).toBe(2);
    expect(countUnreportedPreMergeGateDispatches(rows, "T-1", "code-review", 0, restartAt)).toBe(0);
  });
});

describe("pre-merge unreported-dispatch budget: the seed lane refuses, and writes nothing", () => {
  it("refuses the 4th re-seed of a pure `missing` gate whose 3 dispatches died silently, and writes nothing durably", async () => {
    missingCodeReview();
    const fake = harness(deaths(MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES));

    const result = await run(fake);

    expect(result).toMatchObject({
      rerouted: false,
      reason: "unreported-dispatch-budget-exhausted",
      nodeId: "code-review",
      workflowStepId: "code-review",
      unreportedDispatches: MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES,
    });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(fake.updateTaskAtomic).not.toHaveBeenCalled();
    expect(fake.logEntry).not.toHaveBeenCalled();
    expect(fake.moveTask).not.toHaveBeenCalled();
  });

  it("still seeds at the bound minus one — the allowance is spent AT 3, not under it", async () => {
    missingCodeReview();
    const fake = harness(deaths(MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES - 1));

    await expect(run(fake)).resolves.toMatchObject({ rerouted: true, reason: "seeded" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(1);
  });

  it("applies the same rule to any pre-merge review gate, not only code-review", async () => {
    seedableVia([
      { workflowStepId: "security-review", state: "missing" },
      { workflowStepId: "code-review", state: "approved" },
    ]);
    const fake = harness(deaths(MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES).map((row) => ({
      ...row,
      nodeId: "security-review",
      runId: row.runId.replace(":code-review:", ":security-review:"),
    })));

    await expect(run(fake)).resolves.toMatchObject({
      rerouted: false,
      reason: "unreported-dispatch-budget-exhausted",
      nodeId: "security-review",
    });
  });

  it("is a FLOOR, not a lifetime ceiling: the operator's Restart reopens exactly one episode", async () => {
    missingCodeReview();
    const restartAt = T0 + 2 * 60 * 60_000;
    // Three deaths of the PREVIOUS episode, then the operator clicked Retry, then two deaths after it.
    const rows = [...deaths(3, T0), ...deaths(2, restartAt + 60_000)];
    const durable = {
      log: [{ timestamp: new Date(restartAt).toISOString(), action: `${OPERATOR_RESTART_HISTORY_LINE_PREFIX}column=done)` }],
    };
    const fake = harness(rows, durable);

    // The pre-Restart debt is uncharged, and only the two post-Restart deaths count.
    await expect(run(fake)).resolves.toMatchObject({ rerouted: true, reason: "seeded" });

    // One more death and the reopened episode is spent too — the bound is reachable, not removed.
    const spent = harness([...rows, workItem({ id: 99, createdAt: restartAt + 120_000 })], durable);
    await expect(run(spent)).resolves.toMatchObject({
      rerouted: false,
      reason: "unreported-dispatch-budget-exhausted",
      unreportedDispatches: 3,
    });
  });

  it("charges a `missing` gate beside the verdict-less sibling's own budget, and the shared debt is visible", async () => {
    missingCodeReview();
    // The verdict-less marker budget is untouched (`missing` is not verdict-less), yet the shared DEBT is real:
    // three unreported deaths of either lane refuse the seed with the new, distinct reason.
    const fake = harness([
      workItem({ id: 1, runId: "T-1:failed-no-verdict-pre-merge-gate-reseed:code-review:0" }),
      workItem({ id: 2, runId: "T-1:unrun-pre-merge-gate-reseed:code-review:1" }),
      workItem({ id: 3, createdAt: T0 + 30_000 }),
    ]);

    await expect(run(fake)).resolves.toMatchObject({
      rerouted: false,
      reason: "unreported-dispatch-budget-exhausted",
    });
  });

  it("adds NO extra durable read to a pass that already holds the ledger (one row read per pass, unchanged)", async () => {
    missingCodeReview();
    const fake = harness(deaths(1));

    await run(fake);

    // RUFU-588 established exactly one durable `getTask` per seedable pass; the charge rides its memoised
    // projection, so a card in a loop costs the same reads it cost before this bound existed.
    expect(fake.getTask).toHaveBeenCalledTimes(1);
    expect(fake.listWorkflowWorkItemsForTask).toHaveBeenCalledTimes(1);
  });

  it("reads the operator floor lazily: a card under the bound never pays for a guard that cannot fire", async () => {
    missingCodeReview();
    const durable = { log: [] };
    const fake = harness(deaths(MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES - 1), durable);
    const getTask = fake.getTask;

    await run(fake);

    expect(getTask).toHaveBeenCalledTimes(1);
  });

  it("leaves every pre-existing refusal in front of it untouched", async () => {
    missingCodeReview();
    const fake = harness(deaths(MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES + 2));
    fake.seedWorkspaceCodeReviewContinuationIfIdle = vi.fn(async () => {
      throw new Error("must not reach the seed: the operator hold answers first");
    });

    // An operator hold outranks a charge, and the RUFU-648 closure fence is mirrored onto `paused`, so the
    // hold guard is the one that sees it — the same refusal both cards saw before this bound existed.
    await expect(run(fake, subject({ userPaused: true }))).resolves.toMatchObject({ reason: "operator-held" });
    await expect(run(fake, subject({
      paused: true,
      pausedReason: "OPERATOR_CLOSE_REQUIRED",
      externalBlock: { origin: "operator-closure", code: "OPERATOR_CLOSE_REQUIRED", reason: "delivered" },
    }))).resolves.toMatchObject({ reason: "operator-held" });
    // And the lane's own idle fence still answers before the seed. A card with no deaths yet is the honest
    // fixture for that fence — with the budget already spent, this guard is the one that answers.
    const idle = harness([]);
    idle.seedWorkspaceCodeReviewContinuationIfIdle = vi.fn(async () => ({ seeded: false, reason: "active" }));
    await expect(run(idle)).resolves.toMatchObject({ reason: "active-continuation" });
    expect(fake.updateTaskAtomic).not.toHaveBeenCalled();
    expect(fake.logEntry).not.toHaveBeenCalled();
  });

  /*
  FNXC:UnreportedDispatchBudget 2026-12-01-01:35 (RUFU-1258, AC2 — the half RUFU-610 paid to learn):
  A charge keyed on `state = 'failed'` would bill the card that is merely waiting on slow evidence. Of the 205
  post-merge dispatches RUFU-610 measured, 200 were followed by a real report, and a required `REVISE` closes
  the SAME `workflow-continuation-failed` row a death does. These cases pin the other half of the acceptance
  witness: a gate that answered is charged nothing, so its re-check rhythm is untouched.
  */
  it("seeds a gate that REPORTED after its deaths — the reporting card is never starved", async () => {
    // RUFU-286's protected population: the gate keeps answering (here, verdict-less failures that each
    // completed), and every dead dispatch predates the row it last authored.
    const rows = deaths(MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES + 1);
    const reported = subject({
      workflowStepResults: [gateRow({ completedAt: new Date(T0 + 30 * 60_000).toISOString() })] as WorkflowStepResult[],
    });
    seedableVia([
      { workflowStepId: "security-review", state: "approved" },
      { workflowStepId: "code-review", state: "failed", verdictLessFailed: true },
    ]);
    const fake = harness(rows);

    await expect(run(fake, reported)).resolves.toMatchObject({ rerouted: true, reason: "verdictless-seeded" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(1);
  });

  it("charges nothing for deaths that predate an authored REVISE row or a live pending lease", () => {
    const rows = deaths(MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES);
    const answeredAfter = [gateRow({
      verdict: "REVISE",
      verdictRequired: true,
      completedAt: new Date(T0 + 30 * 60_000).toISOString(),
    })];
    const leasedAfter = [gateRow({
      status: "pending",
      startedAt: new Date(T0 + 30 * 60_000).toISOString(),
    })];

    expect(countUnreportedPreMergeGateDispatches(rows, "T-1", "code-review", preMergeGateReportInstantMs(answeredAfter, "code-review"))).toBe(0);
    expect(countUnreportedPreMergeGateDispatches(rows, "T-1", "code-review", preMergeGateReportInstantMs(leasedAfter, "code-review"))).toBe(0);
    // And the same rows ARE charged while the gate holds nothing — the report, not the row state, is the waiver.
    expect(countUnreportedPreMergeGateDispatches(rows, "T-1", "code-review", 0)).toBe(MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES);
  });

  it("refuses to seed on an UNREADABLE ledger: a rejected work-item read propagates, it never defaults to zero charges", async () => {
    missingCodeReview();
    const fake = harness(deaths(MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES));
    fake.listWorkflowWorkItemsForTask = vi.fn(async () => {
      throw new Error("store unreachable");
    });

    // The same fail-closed posture as both marker budgets and RUFU-490's ledger: charging (or clearing) on a
    // ledger the engine could not read is false evidence, so the pass loses a seed instead of buying a free one.
    await expect(run(fake)).rejects.toThrow("store unreachable");
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(fake.logEntry).not.toHaveBeenCalled();
  });

  it("answers active-continuation for a live holder and costs nothing, even with deaths on the ledger", async () => {
    missingCodeReview();
    // A `held` holder is owned by its blockedReason (RUFU-490), so the hold ledger is never consulted, and two
    // deaths sit under the bound, so the operator floor is never read either. The only answer is the lane's own
    // idle fence, and it stays as cheap as it was before this bound existed.
    const rows = [
      ...deaths(MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES - 1),
      workItem({ id: 50, state: "held", blockedReason: "waiting-for-worktree", createdAt: T0 + 400_000 }),
    ];
    const fake = harness(rows);
    fake.seedWorkspaceCodeReviewContinuationIfIdle = vi.fn(async () => ({ seeded: false, reason: "active" }));

    await expect(run(fake)).resolves.toMatchObject({ reason: "active-continuation" });
    expect(fake.getTask).toHaveBeenCalledTimes(1);
    expect(fake.updateTaskAtomic).not.toHaveBeenCalled();
    expect(fake.logEntry).not.toHaveBeenCalled();
  });

  it("names the bound, the count, and the operator's remedy in the History sentence it earns", () => {
    const line = unreportedDispatchStopLine("code-review", MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES);
    expect(line).toContain("code-review");
    expect(line).toContain(`${MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES} of ${MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES}`);
    expect(line).toContain("automatic re-seeding stopped");
    expect(line).toMatch(/retry the card to reopen one episode/i);
  });
});

/*
FNXC:UnreportedDispatchBudget 2026-12-01-00:51 (RUFU-1258):
The episode floor is only honest while the operator's Restart still writes the line the matcher looks for. A
matcher whose literal no producer writes is not a bound, it is a permanent refusal — the standing rule "a
refusal class must have an owner, and the matcher must consume the SAME exported literal the producer writes"
exists because RUFU-519 parked cards forever on a sentence no lane ever emitted. So the constant is exported,
the matcher consumes the constant (never a copy), and this scan proves the dashboard restart route still authors
that exact opening. The scan is the whole ratchet: it forbids a silent rename on one side while the other keeps
matching nothing.
*/
describe("operator-Restart marker shared between the producer and this budget", () => {
  it("is authored by the restart route that the matcher is written against", () => {
    const producer = readFileSync("../dashboard/src/routes/task-restart-stage.ts", "utf8");
    expect(producer).toContain(`\`${OPERATOR_RESTART_HISTORY_LINE_PREFIX}`);
  });

  it("is consumed by the matcher through the exported constant, never a restated copy", () => {
    const consumer = readFileSync("src/merge/pre-merge-gate-reseed.ts", "utf8");
    expect(consumer).toContain("action.startsWith(OPERATOR_RESTART_HISTORY_LINE_PREFIX)");
    // The literal appears exactly ONCE in this module — its own declaration — so the matcher can never drift
    // from the constant it exports.
    expect(consumer.split('"Retry requested from dashboard ("').length - 1).toBe(1);
  });
});
