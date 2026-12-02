/*
FNXC:ReviewVerdictSurface 2026-11-28-07:19 (RUFU-1243):
A burned review attempt used to be countable only as a total. `ReviewDispatchSweep` spent
`DEFAULT_REVIEW_MAX_ATTEMPTS = 3` on a card whose gate a woken reviewer could not answer, and the terminal line
said `parked: <id> (attempts=3) — no reviewer work dispatched`, which reads as "the reviewer never showed up"
even when every wake had been refused the verdict tool. This file pins the two halves of the fix:

  1. the park is now ATTRIBUTED — one bounded History line naming the withheld class and the lane that owns
     the gate row, from the same classifier the heartbeat offer consumes, so the two cannot name a state
     differently; and
  2. the attribution is READ-ONLY — the bucket a card lands in, its `dispatch` flag, the budget, and the
     ledger close are byte-identical to the pre-change sweep, because RUFU-532 owns that budget and
     explicitly disclaims the write surface. A second writer there is the drift that card exists to prevent.

Assertions name observable writes (a History call, a returned decision object), never a comment or a log
string's wording, except where the sentence itself is the product surface an operator reads.
*/
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CODE_REVIEW_GROUP_ID,
  REVIEWER_RUN_BUDGET_REVIVAL_REASON_PREFIX,
  type Agent,
  type ReviewerRunRow,
  type Task,
  type WorkflowStepResult,
} from "@fusion/core";
import {
  classifyReviewCard,
  DEFAULT_REVIEW_BUDGET_REVIVALS,
  DEFAULT_REVIEW_GRACE_MS,
  DEFAULT_REVIEW_MAX_ATTEMPTS,
  DEFAULT_REVIEW_START_LATENCY_MS,
  REVIEW_DISPATCH_BUDGET_KEY,
  ReviewDispatchSweep,
} from "../scheduling/review-dispatch-sweep.js";
import { optionalStepRevisionLogOutcome } from "../executor/optional-step-revision.js";

/*
FNXC:ReviewVerdictSurface 2026-12-02-04:05 (RUFU-1243 code-review P2):
The pass-level cases at the bottom of this file drive the REAL `tick()` loop, so the reviewer-run ledger the sweep
reads has to come from somewhere that is not a SQL engine. Only the four LEDGER I/O writers/readers are mocked —
`classifyReviewCard`, `decideReviewBudgetRevival`, the withheld-surface classifier, and both narration seams stay
real. Mocking the ledger (an I/O boundary) rather than the decision is what makes the merged
RUFU-532-revival × RUFU-1243-attribution interaction assertable without a database, in the same shape
`review-dispatch-capacity-wait.test.ts` already uses. That cross-card state is the one NEITHER card could cover
from its own file: each was authored against a tree lacking the other's arm, so a green run of either suite
proves nothing about the merged product.
*/
vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  openReviewerRunForTask: vi.fn(),
  completeReviewerRunForTask: vi.fn(),
  invalidateReviewerRunsForTask: vi.fn(),
  listReviewerRunsForTask: vi.fn(),
}));

import {
  completeReviewerRunForTask,
  invalidateReviewerRunsForTask,
  listReviewerRunsForTask,
  openReviewerRunForTask,
} from "@fusion/core";

const openMock = vi.mocked(openReviewerRunForTask);
const completeMock = vi.mocked(completeReviewerRunForTask);
const invalidateMock = vi.mocked(invalidateReviewerRunsForTask);
const listMock = vi.mocked(listReviewerRunsForTask);
import { classifyReviewVerdictSurface } from "../review/review-verdict-surface.js";
import { withheldVerdictSurfaceParkLine } from "../review/review-verdict-surface-notice.js";

const TASK_ID = "RUFU-1243";
const REVIEWER_ID = "agent-reviewer";
const ENTERED_AT = "2026-11-20T00:00:00.000Z";
const NOW = Date.parse("2026-11-27T00:00:00.000Z");

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function gateRow(overrides: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: CODE_REVIEW_GROUP_ID,
    workflowStepName: "Code Review",
    phase: "pre-merge",
    source: "node",
    status: "pending",
    verdictRequired: true,
    reviewKind: "code",
    startedAt: ENTERED_AT,
    ...overrides,
  };
}

function reviewTask(rows: WorkflowStepResult[], extra: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    title: "Park-attribution fixture",
    column: "in-review",
    updatedAt: ENTERED_AT,
    workflowStepResults: rows,
    ...extra,
  } as unknown as Task;
}

/** Three spent attempts — the ledger shape that puts a card in the `parked` bucket. */
function spentAttempts() {
  const closedAt = new Date(NOW - DEFAULT_REVIEW_START_LATENCY_MS - 60_000).toISOString();
  return [1, 2, 3].map((round) => ({
    id: `revrun_${round}`,
    taskId: TASK_ID,
    reviewerAgentId: REVIEWER_ID,
    status: "failed" as const,
    reworkRound: round,
    startedAt: closedAt,
    completedAt: closedAt,
    invalidatedAt: null,
    // A dispatch that REACHED a reviewer and failed: the class `unfinishedAttempts` charges, and the one
    // `reviewBudgetFailureKind` can name. An absent reason would read `unknown` and blur the attribution.
    failureReasons: ["dispatch-failed: reviewer session failed to launch"],
  }));
}

function decide(task: Task) {
  return classifyReviewCard({
    task,
    rows: spentAttempts(),
    activeRun: null,
    reviewerFound: true,
    now: NOW,
    graceMs: DEFAULT_REVIEW_GRACE_MS,
    startLatencyMs: DEFAULT_REVIEW_START_LATENCY_MS,
    maxAttempts: DEFAULT_REVIEW_MAX_ATTEMPTS,
    reviewEnteredAt: Date.parse(ENTERED_AT),
  });
}

/** The sweep with only the seams the narration pass touches. */
function makeSweep(): { sweep: ReviewDispatchSweep; once: ReturnType<typeof vi.fn> } {
  const once = vi.fn(async () => true);
  const store = { getProjectId: () => "proj_park_attr", logEntryOnce: once } as never;
  const sweep = new ReviewDispatchSweep({
    store,
    agentStore: { listAgents: async () => [] } as never,
    heartbeatMonitor: {} as never,
    now: () => NOW,
  });
  return { sweep, once };
}

async function narrate(sweep: ReviewDispatchSweep, task: Task): Promise<void> {
  await (sweep as unknown as {
    announceParkedVerdictSurface: (t: Task) => Promise<void>;
  }).announceParkedVerdictSurface(task);
}

/** The withheld classes the sweep may park on, each with the lane that owns its gate row. */
const WITHHELD_CASES: Array<{ name: string; rows: WorkflowStepResult[]; code: string; owner: string }> = [
  {
    name: "a row already carrying content proof but no verdict",
    rows: [gateRow({ status: "failed", verdict: null as never, reviewInputFingerprint: "sha256:abc" })],
    code: "already-proven",
    owner: "no-verdict-reseed",
  },
  {
    name: "an FN-295 collateral-archive carrier",
    rows: [gateRow({ status: "skipped", verdict: null as never, remediationArchivedAt: ENTERED_AT })],
    code: "archived-carrier",
    owner: "remediation-restore-or-bypass",
  },
  {
    name: "an honest not-run skip",
    rows: [gateRow({ status: "skipped", verdict: null as never, notRunReason: "tooling-unavailable" })],
    code: "honest-not-run",
    owner: "not-run-refusal",
  },
  {
    name: "an operator-waived skip",
    rows: [gateRow({ status: "skipped", verdict: null as never, bypassedBy: "operator-1", bypassReason: "hotfix" })],
    code: "waived",
    owner: "operator-waiver",
  },
  {
    name: "a gate with no result row at all",
    rows: [],
    code: "gate-row-absent",
    owner: "merge-gate-seed",
  },
  {
    name: "every row superseded by newer content",
    rows: [gateRow({ status: "failed", verdict: null as never, supersededAt: ENTERED_AT })],
    code: "all-superseded",
    owner: "review-dispatch-sweep",
  },
];

describe("parked review attempts name the withheld class that consumed them", () => {
  it.each(WITHHELD_CASES)("$name: one History line naming $code and $owner", async ({ rows, code, owner }) => {
    const task = reviewTask(rows);
    expect(classifyReviewVerdictSurface(task)).toMatchObject({ writable: false, code, owner });
    const { sweep, once } = makeSweep();

    await narrate(sweep, task);

    expect(once).toHaveBeenCalledTimes(1);
    const [taskId, opts] = once.mock.calls[0] as unknown as [string, { action: string; dedupeKey: string; windowMs: number }];
    expect(taskId).toBe(TASK_ID);
    // The sentence names the class and the owning lane: the reader can tell WHICH gate state and WHICH lane.
    expect(opts.action).toContain(code);
    expect(opts.action).toContain(owner);
    expect(opts.dedupeKey).toBe(`review-dispatch-parked-withheld:${TASK_ID}:${code}`);
    // The window is a shipped floor, not a per-site literal invented for this arm.
    expect(opts.windowMs).toBeGreaterThan(0);
  });

  it("writes nothing for the class this card made writable, so the widening stays the fix", async () => {
    // RUFU-657's owed-verdict `skipped` row is the motivating shape. It is WRITABLE after Step 1, so a park on
    // it must not be explained by a withheld surface — the reviewer can now answer it.
    const task = reviewTask([
      gateRow({
        status: "skipped",
        verdict: null as never,
        verdictRequired: undefined,
        reviewKind: "code",
        completedAt: ENTERED_AT,
      }),
    ]);
    expect(classifyReviewVerdictSurface(task).writable).toBe(true);
    const { sweep, once } = makeSweep();

    await narrate(sweep, task);

    expect(once).not.toHaveBeenCalled();
  });

  it("keeps a card whose plan excluded code review silent (AC4)", async () => {
    const task = reviewTask([], { enabledWorkflowSteps: ["plan-review"] as never });
    const { sweep, once } = makeSweep();

    await narrate(sweep, task);

    expect(once).not.toHaveBeenCalled();
  });

  it("repeats nothing for an unchanged withheld episode", async () => {
    const task = reviewTask(WITHHELD_CASES[0].rows);
    const { sweep, once } = makeSweep();

    await narrate(sweep, task);
    await narrate(sweep, task);

    expect(once).toHaveBeenCalledTimes(1);
  });

  it("survives a store without the once-seam and a throwing one, without failing the pass", async () => {
    const task = reviewTask(WITHHELD_CASES[1].rows);
    const bare = new ReviewDispatchSweep({
      store: { getProjectId: () => null } as never,
      agentStore: { listAgents: async () => [] } as never,
      heartbeatMonitor: {} as never,
      now: () => NOW,
    });
    await expect(narrate(bare, task)).resolves.toBeUndefined();

    const throwing = new ReviewDispatchSweep({
      store: { getProjectId: () => null, logEntryOnce: async () => { throw new Error("log sink down"); } } as never,
      agentStore: { listAgents: async () => [] } as never,
      heartbeatMonitor: {} as never,
      now: () => NOW,
    });
    await expect(narrate(throwing, task)).resolves.toBeUndefined();
  });
});

describe("park attribution is read-only over the dispatch classification", () => {
  it("every review-lane card still lands in exactly one bucket, parked included", () => {
    const cases = [...WITHHELD_CASES.map((c) => c.rows), [gateRow()], [gateRow({ status: "skipped", verdict: "approve" })]];
    for (const rows of cases) {
      const decision = decide(reviewTask(rows));
      expect(typeof decision.bucket).toBe("string");
      expect(decision.bucket).not.toBe("");
      expect(typeof decision.dispatch).toBe("boolean");
    }
  });

  it("the park decision is byte-identical whatever the withheld class is", () => {
    // The attribution may not steer dispatch: same ledger, same bucket, same flags, for a withheld row and for
    // a plain pending row. A difference here would mean this arm quietly became a second dispatch authority.
    const withheld = decide(reviewTask(WITHHELD_CASES[0].rows));
    const pending = decide(reviewTask([gateRow()]));
    const absent = decide(reviewTask([]));
    const expected = { bucket: "parked", dispatch: false, supersedeFirst: false, nextRound: 1 };

    expect(withheld).toEqual(expected);
    expect(pending).toEqual(expected);
    // A gate with no row and no ledger history is the seed lane's shape, but with THREE spent attempts the
    // ledger's `newest` row still decides, so the park wins over any withheld-class reasoning.
    expect(absent).toEqual(expected);
  });

  /*
   * A structural call-site guard, not a prose assertion: the unit tests above drive the narration method
   * directly, so this scan proves the sweep's per-candidate loop reaches it exactly once and consumes the shared
   * classifier exactly once. It says nothing about WHICH bucket the arm keys on — that is the pass-level
   * `tick()` block at the bottom of this file, which drives the production loop over a mocked ledger.
   */
  it("reaches the attribution from the per-candidate loop, exactly once", () => {
    const source = readFileSync(new URL("../scheduling/review-dispatch-sweep.ts", import.meta.url), "utf8");
    expect(occurrences(source, "await this.announceParkedVerdictSurface(candidate.task)")).toBe(1);
    expect(occurrences(source, "private async announceParkedVerdictSurface(")).toBe(1);
    // One consumption site for the shared classifier in this lane, so the sweep cannot grow a second opinion.
    expect(occurrences(source, "classifyReviewVerdictSurface(")).toBe(1);
  });

  it("names the same class the wake-side notice reads, from one classifier", () => {
    for (const { rows, code } of WITHHELD_CASES) {
      const task = reviewTask(rows);
      const surface = classifyReviewVerdictSurface(task);
      expect(surface.code).toBe(code);
      // The park sentence and the wake sentence are built from the same decision object, so a rename is one edit.
      expect(withheldVerdictSurfaceParkLine(TASK_ID, surface)).toContain(code);
    }
  });
});

/*
FNXC:ReviewVerdictSurface 2026-12-02-04:22 (RUFU-1243, code-review P1/P2 remediation):
THE ONE STATE NO SINGLE CARD'S SUITE CAN COVER, SO IT IS Pinned HERE AND NOWHERE ELSE.

Measured at review time: `git merge-tree --write-tree main HEAD` reported a CONFLICT in this exact file, because
RUFU-532 step 2 (`reviveExhaustedReviewBudget`) and this card's `announceParkedVerdictSurface` arm were both
inserted immediately after `const decision = classify(rows)`. Whichever side loses that resolution keeps a loop
that reads the OTHER side's variable, and both failure modes are silent:
  - keying on the PRE-revival `decision` announces "Review attempts for X are spent and no Code Review verdict
    was recorded" (a durable History line) on a card whose epoch the same pass had just retired and which it was
    dispatching in that same pass — a park that never stood, on the one surface an operator reads;
  - keying on the POST-revival bucket while RUFU-532's class count reads the pre-revival one would double-count
    a revived card as parked AND dispatched, which is the accounting RUFU-532 explicitly disclaims.
Neither direction is assertable from either card's own file: each suite was authored against a tree that lacked
the other's arm, so a green run of `review-lane-dispatch-sweep.test.ts` or of the unit halves above proves
nothing about the MERGED product. These two cases drive the real `runPass()` over a mocked ledger and are the
AC3 pin for this interaction.
*/

/** Rows the in-memory ledger holds for the pass-driven cases. */
let passLedger: ReviewerRunRow[];
/** Everything the card's History received during the pass, in write order. */
let passLog: NonNullable<Task["log"]>;
/** Every `logEntryOnce` call the pass made, so an assertion can key on the dedupe key rather than the count. */
let passOnceCalls: Array<{ taskId: string; dedupeKey: string; action: string }>;
/** Every run-audit row the pass accepted, kept by mutation type. */
let passAuditRows: Array<{ mutationType: string; metadata?: Record<string, unknown> }>;

function reviewer(id: string): Agent {
  return { id, roles: ["reviewer"], runtimeConfig: { enabled: true } } as unknown as Agent;
}

/** One spent attempt row, shaped exactly like the real ledger's verdict-less failures. */
function passRow(round: number): ReviewerRunRow {
  const closedAt = new Date(NOW - DEFAULT_REVIEW_START_LATENCY_MS - 60_000).toISOString();
  return {
    id: `revrun_${round}`,
    taskId: TASK_ID,
    reviewerAgentId: REVIEWER_ID,
    status: "failed",
    reworkRound: round,
    startedAt: closedAt,
    completedAt: closedAt,
    invalidatedAt: null,
    failureReasons: ["dispatch-failed: reviewer session failed to launch"],
  };
}

/**
 * A card History line in the shape `countOptionalStepRevisionAttempts` counts: the `attempt N/M` form lives in
 * `action` and the budget key marker in the first marker line of `outcome`. Seeding N of these is how a case
 * says "the bounded revival was already spent" without a second pass's worth of dispatch machinery.
 */
function spentRevivalEntry(attempt: number, limit: number) {
  return {
    timestamp: ENTERED_AT,
    action: `Auto-reviving exhausted reviewer dispatch budget for '${CODE_REVIEW_GROUP_ID}' (attempt ${attempt}/${limit})`,
    outcome: optionalStepRevisionLogOutcome("Retired 3 verdict-less attempt(s).", REVIEW_DISPATCH_BUDGET_KEY),
  };
}

interface PassInput {
  /** The card's `code-review` gate rows — this is what decides the withheld class. */
  gateRows: WorkflowStepResult[];
  /** Spent-attempt rows the ledger holds when the pass starts. */
  ledger: ReviewerRunRow[];
  /** Revival lines already on the card, i.e. how much of RUFU-532's bound is consumed. */
  priorRevivals?: number;
}

function makePassHarness(input: PassInput) {
  const wakeInputs: Array<Record<string, unknown>> = [];
  // A COPY of the caller's array: the pass appends its own opened attempt, while the row OBJECTS stay shared
  // so a test can assert on the epoch rows it built without seeing the sweep's new live row.
  passLedger = [...input.ledger];
  passLog = Array.from({ length: input.priorRevivals ?? 0 }, (_unused, index) => (
    spentRevivalEntry(index + 1, DEFAULT_REVIEW_BUDGET_REVIVALS)
  ));
  const listed = reviewTask(input.gateRows) as unknown as Record<string, unknown>;
  const store = {
    getProjectId: () => "proj_park_attr",
    getRootDir: () => "",
    getSettings: async () => ({}),
    listTasks: async () => [listed],
    // The revival re-read: `findReviewLaneCandidates` lists with `excludeLog: true`, so only THIS read can
    // answer the bound, which is why the fixture's prior-revival lines live here and not on the listed row.
    getTask: async () => ({ id: TASK_ID, column: "in-review", log: passLog }),
    getTaskWorkflowSelection: () => undefined,
    getTaskWorkflowSelectionsAsync: async (ids: string[]) => new Map(
      ids.map((id) => [id, { workflowId: "builtin:coding", stepIds: [] }]),
    ),
    asyncLayer: {
      projectId: "proj_park_attr",
      transactionImmediate: async () => [] as unknown[],
    },
    logEntry: async (_taskId: string, action: string, outcome: string) => {
      passLog.push({ timestamp: new Date(NOW).toISOString(), action, outcome });
    },
    logEntryOnce: async (taskId: string, entry: { action: string; outcome: string; dedupeKey: string }) => {
      passOnceCalls.push({ taskId, dedupeKey: entry.dedupeKey, action: entry.action });
      passLog.push({ timestamp: new Date(NOW).toISOString(), action: entry.action, outcome: entry.outcome });
      return true;
    },
    recordRunAuditEvent: async (row: { mutationType: string; metadata?: Record<string, unknown> }) => {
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
    projectId: "proj_park_attr",
    graceMs: 0,
    now: () => NOW,
  });
  return { sweep, wakeInputs };
}

/** Averages the settle of the fire-and-forget close the sweep hangs off the wake promise. */
async function drainPass(): Promise<void> {
  for (let pass = 0; pass < 5; pass += 1) await new Promise((resolve) => setImmediate(resolve));
}

function parkedWithheldLines(): Array<{ action: string; dedupeKey: string }> {
  return passOnceCalls.filter((call) => call.dedupeKey.startsWith(`review-dispatch-parked-withheld:${TASK_ID}`));
}

function auditRowsOfType(mutationType: string): Array<{ mutationType: string; metadata?: Record<string, unknown> }> {
  return passAuditRows.filter((row) => row.mutationType === mutationType);
}

beforeEach(() => {
  passLedger = [];
  passLog = [];
  passOnceCalls = [];
  passAuditRows = [];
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
  completeMock.mockImplementation(async (_store, close) => {
    const row = passLedger.find((candidate) => candidate.id === close.id);
    if (!row || row.completedAt !== null || row.invalidatedAt !== null) return false;
    row.status = close.status;
    row.completedAt = close.at;
    row.failureReasons = close.failureReasons ?? null;
    return true;
  });
  invalidateMock.mockReset();
  invalidateMock.mockImplementation(async (_store, taskId, at, reason) => {
    let retired = 0;
    for (const row of passLedger) {
      if (row.taskId !== taskId || row.invalidatedAt !== null) continue;
      row.invalidatedAt = at;
      if (reason) row.failureReasons = [...(row.failureReasons ?? []), reason];
      retired += 1;
    }
    return retired;
  });
  listMock.mockReset();
  listMock.mockImplementation(async () => [...passLedger]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("the parked attribution and RUFU-532's bounded revival answer one post-revival bucket", () => {
  // A narrated withheld class: an FN-295 collateral-archive carrier owns its own gate row, so a woken
  // reviewer cannot answer it and the class is exactly what the park sentence is for.
  const WITHHELD_GATE_ROWS = [gateRow({
    status: "skipped",
    verdict: null as never,
    remediationArchivedAt: ENTERED_AT,
  })];

  it("says nothing for a card the same pass just revived and dispatched", async () => {
    const epoch = [passRow(1), passRow(2), passRow(3)];
    const { sweep, wakeInputs } = makePassHarness({
      gateRows: WITHHELD_GATE_ROWS,
      ledger: epoch,
      priorRevivals: 0,
    });
    expect(epoch.map((row) => row.invalidatedAt)).toEqual([null, null, null]);

    const result = await sweep.tick(new Date(NOW));
    await drainPass();

    // The revival landed in THIS pass and the card was dispatched on its post-revival bucket.
    expect(result.classes.parked).toBe(0);
    expect(result.dispatched).toEqual([TASK_ID]);
    expect(wakeInputs).toHaveLength(1);
    // The epoch close is RUFU-532's own, attributed by its reason prefix, and it is the ONLY invalidation.
    expect(invalidateMock).toHaveBeenCalledTimes(1);
    expect(invalidateMock.mock.calls[0]![3]).toContain(REVIEWER_RUN_BUDGET_REVIVAL_REASON_PREFIX);
    expect(epoch.every((row) => row.invalidatedAt !== null)).toBe(true);
    // The pre-revival bucket WAS `parked`, so this is the assertion that fails if the arm reads `decision`.
    expect(parkedWithheldLines()).toEqual([]);
    expect(passOnceCalls).toEqual([]);
    // The dispatch side writes no new event, so no withheld-surface row may appear on a pass that dispatched.
    expect(auditRowsOfType("task:review-verdict-surface-withheld")).toEqual([]);
  });

  it("names the class exactly once once the revival bound is genuinely spent", async () => {
    const epoch = [passRow(1), passRow(2), passRow(3)];
    const before = JSON.parse(JSON.stringify(epoch)) as ReviewerRunRow[];
    const { sweep, wakeInputs } = makePassHarness({
      gateRows: WITHHELD_GATE_ROWS,
      ledger: epoch,
      priorRevivals: DEFAULT_REVIEW_BUDGET_REVIVALS,
    });

    const result = await sweep.tick(new Date(NOW));
    await drainPass();

    // The terminal park stands: nothing retired, nothing dispatched, the ledger untouched.
    expect(result.classes.parked).toBe(1);
    expect(result.dispatched).toEqual([]);
    expect(wakeInputs).toEqual([]);
    expect(epoch).toEqual(before);
    expect(invalidateMock).not.toHaveBeenCalled();
    // This card's contribution: one History line, keyed on the class, naming it and its owning lane.
    const lines = parkedWithheldLines();
    expect(lines).toHaveLength(1);
    const surface = classifyReviewVerdictSurface(reviewTask(WITHHELD_GATE_ROWS));
    expect(surface.writable).toBe(false);
    expect(lines[0]!.dedupeKey).toBe(`review-dispatch-parked-withheld:${TASK_ID}:${surface.code}`);
    expect(lines[0]!.action).toContain(surface.code);
    expect(lines[0]!.action).toContain(surface.owner);
    // RUFU-532 owns the durable record of the spent budget, and it is the row this arm deliberately does NOT
    // duplicate: the park is attributable from its own event plus this card's History line, not a third event.
    expect(auditRowsOfType("task:review-dispatch-budget-exhausted")).toHaveLength(1);
    expect(auditRowsOfType("task:review-verdict-surface-withheld")).toEqual([]);
  });
});
