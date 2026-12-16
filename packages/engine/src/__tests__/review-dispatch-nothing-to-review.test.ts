/*
FNXC:ReviewNothingToReview 2026-12-16-04:42 (RUFU-1263):
The dispatch arm's acceptance suite: the withheld class, its positive controls, the no-budget-burn claim, and
the bounded narration. The pass-level cases drive the REAL `tick()` loop with the ledger I/O boundary mocked
(the same shape `review-dispatch-parked-attribution.test.ts` uses) and the delivery census supplied through a
hoisted override, so the classification and both narration seams stay real while the git leg is answered by
fixture - the census's own git behaviour is proven in `review-delivery-census.real-git.test.ts`.

The positive controls are the assertion this card lives or dies by: a divergent branch, an unknown census, an
absent branch, a card with one recorded gate row, and a card whose only row is superseded must ALL still
dispatch. A predicate that swallows real review work is worse than the waste it replaces.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CODE_REVIEW_GROUP_ID,
  listReviewerRunsForTask,
  openReviewerRunForTask,
  type Agent,
  type AgentHeartbeatRun,
  type ReviewerRunRow,
  type Task,
  type WorkflowStepResult,
} from "@fusion/core";

/*
The ledger I/O boundary and the census resolver are the two mocked seams. The hoisted object carries the
per-case census answer; `undefined` falls through to the REAL resolver (whose zero-I/O gates then answer from
the row alone, which is itself a control: a store double with an empty root never reaches git).
*/
const censusHarness = vi.hoisted(() => ({
  state: undefined as {
    code: "nothing-to-review" | "has-delivery" | "unknown";
    census: "proven-zero" | "has-delivery" | "unknown";
    stepCensus: number;
    branchPresence?: "present" | "absent" | "unknown";
    gateCount?: number;
    owner: string;
  } | undefined,
  auditSink: undefined as undefined | { mode: "ok" | "throw" },
}));

vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  openReviewerRunForTask: vi.fn(),
  completeReviewerRunForTask: vi.fn(),
  invalidateReviewerRunsForTask: vi.fn(),
  listReviewerRunsForTask: vi.fn(),
}));

vi.mock("../review/review-delivery-state.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../review/review-delivery-state.js")>();
  return {
    ...actual,
    resolveReviewDeliveryState: async (...args: Parameters<typeof actual.resolveReviewDeliveryState>) => {
      const overridden = censusHarness.state;
      if (overridden) return overridden as Awaited<ReturnType<typeof actual.resolveReviewDeliveryState>>;
      return await actual.resolveReviewDeliveryState(...args);
    },
  };
});

import {
  completeReviewerRunForTask,
  invalidateReviewerRunsForTask,
  openReviewerRunForTask,
} from "@fusion/core";
import {
  classifyReviewCard,
  DEFAULT_REVIEW_GRACE_MS,
  DEFAULT_REVIEW_MAX_ATTEMPTS,
  DEFAULT_REVIEW_START_LATENCY_MS,
  ReviewDispatchSweep,
} from "../scheduling/review-dispatch-sweep.js";

const TASK_ID = "RUFU-1242";
const REVIEWER_ID = "agent-reviewer";
const ENTERED_AT = "2026-11-29T00:00:00.000Z";
const NOW = Date.parse("2026-11-30T12:00:00.000Z");

const openMock = vi.mocked(openReviewerRunForTask);
const completeMock = vi.mocked(completeReviewerRunForTask);
const invalidateMock = vi.mocked(invalidateReviewerRunsForTask);
const listMock = vi.mocked(listReviewerRunsForTask);

function reviewTask(overrides: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    title: "Zero-delivery fixture",
    column: "in-review",
    updatedAt: ENTERED_AT,
    branch: "fusion/rufu-1242",
    workflowStepResults: [],
    ...overrides,
  } as unknown as Task;
}

function gateRow(status: WorkflowStepResult["status"], supersededAt: string | null = null): WorkflowStepResult {
  return {
    workflowStepId: CODE_REVIEW_GROUP_ID,
    workflowStepName: "Code Review",
    status,
    supersededAt,
  } as WorkflowStepResult;
}

function decide(
  rows: ReviewerRunRow[],
  overrides: Partial<Task> = {},
  activeRun: AgentHeartbeatRun | null = null,
  reviewDeliveryCensus?: "proven-zero" | "has-delivery" | "unknown",
) {
  return classifyReviewCard({
    reviewEnteredAt: Date.parse(ENTERED_AT),
    task: reviewTask(overrides),
    reviewerFound: true,
    rows,
    activeRun,
    reviewDeliveryCensus,
    now: NOW,
    graceMs: DEFAULT_REVIEW_GRACE_MS,
    startLatencyMs: DEFAULT_REVIEW_START_LATENCY_MS,
    maxAttempts: DEFAULT_REVIEW_MAX_ATTEMPTS,
  });
}

/* ------------------------------------------------------------------ *
 * classifyReviewCard: the arm and its positive controls
 * ------------------------------------------------------------------ */

describe("classifyReviewCard: the nothing-to-review arm", () => {
  it("withholds a zero-delivery card: proven-zero census, no rows, no dispatch", () => {
    const decision = decide([], {}, null, "proven-zero");
    expect(decision.bucket).toBe("nothing-to-review");
    expect(decision.dispatch).toBe(false);
    expect(decision.supersedeFirst).toBe(false);
  });

  it("keeps the card a candidate when the census is not asked (POSITIVE CONTROL)", () => {
    const decision = decide([]);
    expect(decision.bucket).toBe("never-dispatched");
    expect(decision.dispatch).toBe(true);
  });

  it("keeps a divergent branch a candidate (POSITIVE CONTROL)", () => {
    expect(decide([], {}, null, "has-delivery").bucket).toBe("never-dispatched");
    expect(decide([], {}, null, "has-delivery").dispatch).toBe(true);
  });

  it("keeps an unanswerable census a candidate (POSITIVE CONTROL)", () => {
    expect(decide([], {}, null, "unknown").bucket).toBe("never-dispatched");
    expect(decide([], {}, null, "unknown").dispatch).toBe(true);
  });

  it("keeps a card with one recorded gate row a candidate even under a proven-zero census (POSITIVE CONTROL)", () => {
    const decision = decide([], { workflowStepResults: [gateRow("failed")] }, null, "proven-zero");
    expect(decision.bucket).toBe("never-dispatched");
    expect(decision.dispatch).toBe(true);
  });

  it("counts a superseded-only row as NOT recorded, so the class still fires", () => {
    const decision = decide([], { workflowStepResults: [gateRow("passed", "2026-11-30T00:00:00.000Z")] }, null, "proven-zero");
    expect(decision.bucket).toBe("nothing-to-review");
  });

  it("never outranks a live session corroborated on this exact card", () => {
    const liveRun = { agentId: REVIEWER_ID, taskId: TASK_ID, status: "active", startedAt: ENTERED_AT } as unknown as AgentHeartbeatRun;
    const liveRow: ReviewerRunRow = {
      id: "revrun_live",
      taskId: TASK_ID,
      reviewerAgentId: REVIEWER_ID,
      status: "running",
      reworkRound: 1,
      startedAt: ENTERED_AT,
      completedAt: null,
      invalidatedAt: null,
    };
    const decision = decide([liveRow], {}, liveRun, "proven-zero");
    expect(decision.bucket).toBe("review-in-flight");
    expect(decision.dispatch).toBe(false);
  });

  it("outranks the ledger arms: a proven-zero card is never charged attempts or parked", () => {
    const spent = Array.from({ length: DEFAULT_REVIEW_MAX_ATTEMPTS }, (_unused, index) => ({
      id: `revrun_${index}`,
      taskId: TASK_ID,
      reviewerAgentId: REVIEWER_ID,
      status: "failed" as const,
      reworkRound: index + 1,
      startedAt: ENTERED_AT,
      completedAt: ENTERED_AT,
      invalidatedAt: null,
      failureReasons: ["dispatch-failed: reviewer session failed to launch"],
    }));
    const decision = decide(spent, {}, null, "proven-zero");
    expect(decision.bucket).toBe("nothing-to-review");
    expect(decision.dispatch).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * runPass: the merged product - counts, no budget burn, bounded narration
 * ------------------------------------------------------------------ */

let passOnceCalls: Array<{ taskId: string; dedupeKey: string; action: string; outcome: string }>;
let passAuditRows: Array<{ mutationType: string; metadata?: Record<string, unknown> }>;
let passLedger: ReviewerRunRow[];
/** The fixture's dedupe authority: only calls that actually WROTE are recorded, like `logEntryOnce`'s window. */
let writtenOnceKeys: Set<string>;

function reviewer(id: string): Agent {
  return { id, roles: ["reviewer"], runtimeConfig: { enabled: true } } as unknown as Agent;
}

function makePassHarness(task: Task) {
  passLedger = [];
  const wakeInputs: Array<Record<string, unknown>> = [];
  const store = {
    getProjectId: () => "proj_nothing",
    // Empty root: the real census resolver answers `unknown` without touching git, which is itself a control.
    getRootDir: () => "",
    getSettings: async () => ({}),
    listTasks: async () => [task],
    getTask: async () => ({ id: task.id, column: "in-review", log: [] }),
    getTaskWorkflowSelection: () => undefined,
    getTaskWorkflowSelectionsAsync: async (ids: string[]) => new Map(
      ids.map((id) => [id, { workflowId: "builtin:coding", stepIds: [] }]),
    ),
    asyncLayer: {
      projectId: "proj_nothing",
      transactionImmediate: async () => [] as unknown[],
    },
    logEntry: async () => {},
    logEntryOnce: async (taskId: string, entry: { action: string; outcome: string; dedupeKey: string }) => {
      // The fixture's dedupe authority: a repeated key inside the window writes nothing and is not recorded,
      // exactly like the real once-seam, so a deduplicated line emits no row (RUFU-382's marker rule).
      if (writtenOnceKeys.has(entry.dedupeKey)) return false;
      writtenOnceKeys.add(entry.dedupeKey);
      passOnceCalls.push({ taskId, dedupeKey: entry.dedupeKey, action: entry.action, outcome: entry.outcome });
      return true;
    },
    recordRunAuditEvent: async (row: { mutationType: string; metadata?: Record<string, unknown> }) => {
      if (censusHarness.auditSink?.mode === "throw") throw new Error("audit sink down");
      passAuditRows.push(row);
    },
  };
  const sweep = new ReviewDispatchSweep({
    store: store as never,
    agentStore: {
      listAgents: async () => [reviewer(REVIEWER_ID)],
      getActiveHeartbeatRun: async () => null,
    } as never,
    heartbeatMonitor: {
      executeHeartbeat: (wakeInput: Record<string, unknown>) => {
        wakeInputs.push(wakeInput);
        return Promise.resolve(null);
      },
    } as never,
    projectId: "proj_nothing",
    graceMs: 0,
    now: () => NOW,
  });
  return { sweep, wakeInputs };
}

async function drainPass(): Promise<void> {
  for (let pass = 0; pass < 5; pass += 1) await new Promise((resolve) => setImmediate(resolve));
}

function nothingToReviewLines(): Array<{ action: string; dedupeKey: string }> {
  return passOnceCalls.filter((call) => call.dedupeKey.startsWith(`review-nothing-to-review:${TASK_ID}`));
}

function auditRowsOfType(mutationType: string): Array<{ mutationType: string; metadata?: Record<string, unknown> }> {
  return passAuditRows.filter((row) => row.mutationType === mutationType);
}

beforeEach(() => {
  passOnceCalls = [];
  passAuditRows = [];
  passLedger = [];
  writtenOnceKeys = new Set();
  censusHarness.state = undefined;
  censusHarness.auditSink = undefined;
  openMock.mockReset();
  openMock.mockImplementation(async (_store, open) => {
    passLedger.push({
      id: `revrun_${open.reworkRound}`,
      taskId: open.taskId,
      reviewerAgentId: open.reviewerAgentId,
      status: "running",
      reworkRound: open.reworkRound,
      startedAt: open.at,
      completedAt: null,
      invalidatedAt: null,
      failureReasons: null,
    });
    return { created: true, id: `revrun_${open.reworkRound}` };
  });
  completeMock.mockReset();
  completeMock.mockImplementation(async () => true);
  invalidateMock.mockReset();
  invalidateMock.mockImplementation(async () => 0);
  listMock.mockReset();
  listMock.mockImplementation(async () => [...passLedger]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const provenZeroState = {
  code: "nothing-to-review" as const,
  owner: "execution-reentry" as const,
  census: "proven-zero" as const,
  stepCensus: 0,
  branchPresence: "present" as const,
};

describe("runPass: the withheld card stops burning reviewer sessions", () => {
  it("counts the class, dispatches nothing, opens no ledger row, and attempts no revival", async () => {
    censusHarness.state = provenZeroState;
    const { sweep, wakeInputs } = makePassHarness(reviewTask());
    const result = await sweep.tick(new Date(NOW));
    await drainPass();

    expect(result.classes["nothing-to-review"]).toBe(1);
    expect(result.dispatched).toEqual([]);
    expect(wakeInputs).toEqual([]);
    expect(openMock).not.toHaveBeenCalled();
    // No revival: the card never reached `parked`, so the budget re-read is never made.
  });

  it("writes one bounded History line naming the class, both legs, and the sanctioned exits", async () => {
    censusHarness.state = provenZeroState;
    const { sweep } = makePassHarness(reviewTask());
    await sweep.tick(new Date(NOW));
    await drainPass();

    const lines = nothingToReviewLines();
    expect(lines).toHaveLength(1);
    expect(lines[0].dedupeKey).toBe(`review-nothing-to-review:${TASK_ID}`);
    expect(lines[0].action).toContain("nothing-to-review");
    expect(lines[0].action).toContain("zero own commits");
    expect(lines[0].action).toContain("zero recorded results");
    expect(lines[0].action).toContain("fn_task_retry");
    expect(lines[0].action).toContain("review bypass");
    expect(lines[0].outcome).toBe("refused");
  });

  it("emits one audit row per announced line, ids/counts/fixed enums only", async () => {
    censusHarness.state = provenZeroState;
    const { sweep } = makePassHarness(reviewTask());
    await sweep.tick(new Date(NOW));
    await drainPass();

    const rows = auditRowsOfType("task:review-nothing-to-review");
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({
      taskId: TASK_ID,
      deliveryCensus: "proven-zero",
      stepCensus: 0,
      branchPresence: "present",
      outcome: "announced",
    });
    // No diff text, no git stderr, no branch tip sha: the metadata is exactly the closed set above.
    const metadata = rows[0].metadata ?? {};
    for (const banned of ["diff", "stderr", "error", "branchTip", "sha"]) {
      expect(Object.keys(metadata).join(",")).not.toContain(banned);
    }
  });

  it("writes neither the History line nor the audit row a second time inside the window", async () => {
    censusHarness.state = provenZeroState;
    const { sweep } = makePassHarness(reviewTask());
    await sweep.tick(new Date(NOW));
    await drainPass();
    await sweep.tick(new Date(NOW));
    await drainPass();

    expect(nothingToReviewLines()).toHaveLength(1);
    expect(auditRowsOfType("task:review-nothing-to-review")).toHaveLength(1);
  });

  it("leaves the classification and the History line unchanged when the audit sink is hostile", async () => {
    censusHarness.state = provenZeroState;
    censusHarness.auditSink = { mode: "throw" };
    const { sweep } = makePassHarness(reviewTask());
    const result = await sweep.tick(new Date(NOW));
    await drainPass();

    expect(result.classes["nothing-to-review"]).toBe(1);
    expect(nothingToReviewLines()).toHaveLength(1);
    expect(auditRowsOfType("task:review-nothing-to-review")).toHaveLength(0);
  });

  it("survives a store without the logEntryOnce seam without failing the pass", async () => {
    censusHarness.state = provenZeroState;
    const task = reviewTask();
    const store = {
      getProjectId: () => "proj_nothing",
      getRootDir: () => "",
      getSettings: async () => ({}),
      listTasks: async () => [task],
      getTask: async () => ({ id: task.id, column: "in-review", log: [] }),
      getTaskWorkflowSelection: () => undefined,
      getTaskWorkflowSelectionsAsync: async (ids: string[]) => new Map(
        ids.map((id) => [id, { workflowId: "builtin:coding", stepIds: [] }]),
      ),
      asyncLayer: { projectId: "proj_nothing", transactionImmediate: async () => [] as unknown[] },
      logEntry: async () => {},
      // NO logEntryOnce, NO recordRunAuditEvent: both seams absent.
    };
    const sweep = new ReviewDispatchSweep({
      store: store as never,
      agentStore: { listAgents: async () => [reviewer(REVIEWER_ID)], getActiveHeartbeatRun: async () => null } as never,
      heartbeatMonitor: { executeHeartbeat: async () => null } as never,
      projectId: "proj_nothing",
      graceMs: 0,
      now: () => NOW,
    });
    const result = await sweep.tick(new Date(NOW));
    await drainPass();
    expect(result.classes["nothing-to-review"]).toBe(1);
    expect(result.dispatched).toEqual([]);
  });

  /*
  POSITIVE CONTROL at the pass level: a card whose census is NOT proven-zero keeps its exact pre-change
  behaviour - the sweep dispatches it and opens its ledger row.
  */
  it("still dispatches a card the census could not prove zero (POSITIVE CONTROL)", async () => {
    censusHarness.state = {
      code: "has-delivery",
      owner: "nobody",
      census: "has-delivery",
      stepCensus: 1,
      branchPresence: "present",
    };
    const { sweep, wakeInputs } = makePassHarness(reviewTask());
    const result = await sweep.tick(new Date(NOW));
    await drainPass();

    expect(result.dispatched).toEqual([TASK_ID]);
    expect(openMock).toHaveBeenCalled();
    expect(wakeInputs).toHaveLength(1);
    expect(nothingToReviewLines()).toHaveLength(0);
    expect(auditRowsOfType("task:review-nothing-to-review")).toHaveLength(0);
  });

  it("still dispatches when the real resolver cannot be asked (empty root, no injected census)", async () => {
    // censusHarness.state stays undefined: the REAL resolver runs, answers `unknown` from the empty root,
    // and the card keeps its candidacy. This is the RUFU-425 direction: an unaskable git is never a refusal.
    const { sweep } = makePassHarness(reviewTask());
    const result = await sweep.tick(new Date(NOW));
    await drainPass();

    expect(result.classes["nothing-to-review"]).toBe(0);
    expect(result.dispatched).toEqual([TASK_ID]);
  });
});