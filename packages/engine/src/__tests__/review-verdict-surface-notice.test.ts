/**
 * FNXC:ReviewVerdictSurface 2026-11-28-07:05 (RUFU-1243):
 * AC2 / AC3 for the WITHHELD half: a withheld verdict surface must become a named, durable refusal that
 * identifies its owning lane, and it must stay silent where the absence is a designed non-gate.
 *
 * The failure this replaces was not a missing row so much as a missing SENTENCE. 26 owed-verdict wakes on
 * 2026-11-27 each ended with a task document plus prose the agent wrote about itself; nothing on the card or
 * in run-audit said WHY the surface was absent, so the three-attempt park at
 * `DEFAULT_REVIEW_MAX_ATTEMPTS = 3` was unattributable from board state. These tests therefore assert the
 * durable artifacts, not the in-memory decision: the `logEntryOnce` write (its text naming class and owner,
 * its dedupe key, its window floor) and the `task:review-verdict-surface-withheld` audit row, plus the
 * absence of both where AC4 requires silence.
 *
 * AC3's other half - that a wake which OWES a verdict gets the tool instead of a notice - is pinned in
 * `review-verdict-surface-parity.test.ts`; the first case here is the one that proves the two halves are
 * disjoint at the real injection seam rather than overlapping.
 */
import { describe, expect, it, vi } from "vitest";
import {
  CODE_REVIEW_GROUP_ID,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  type Task,
  type WorkflowStepResult,
} from "@fusion/core";
import { appendHeartbeatReviewVerdictTool } from "../agent-heartbeat.js";
import { classifyReviewVerdictSurface } from "../review/review-verdict-surface.js";
import {
  recordWithheldReviewVerdictSurface,
  withheldVerdictSurfaceDedupeKey,
  withheldVerdictSurfaceHistoryLine,
} from "../review/review-verdict-surface-notice.js";

const TASK_ID = "RUFU-1243";
const REVIEWER = "agent-reviewer";
const OTHER_REVIEWER = "agent-other-reviewer";

function gateRow(overrides: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: CODE_REVIEW_GROUP_ID,
    workflowStepName: "Code Review",
    phase: "pre-merge",
    source: "node",
    status: "pending",
    verdictRequired: true,
    reviewKind: "code",
    startedAt: "2026-11-28T07:00:00.000Z",
    ...overrides,
  };
}

function makeTask(rows: WorkflowStepResult[], extra: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    column: "in-review",
    worktree: "/tmp/rufu-1243-notice",
    branch: "fusion/RUFU-1243",
    workflowStepResults: rows,
    ...extra,
  } as Task;
}

/**
 * FN-279's `already-proven` class - the shape RUFU-864 actually carried (a verdict-less row that already
 * holds `reviewInputFingerprint`). It is the canonical NARRATABLE withhold: the surface is correctly absent
 * and another lane owns the row, so the card must say so.
 */
function alreadyProvenTask(): Task {
  return makeTask([gateRow({ status: "failed", verdict: null as never, reviewInputFingerprint: "c".repeat(40) })]);
}

interface NoticeStoreOptions {
  /** What the durable once-writer answers: appended, suppressed-inside-window, refused, or never settled. */
  onceResult?: "appended" | "duplicate" | "throws" | "hangs";
}

function createNoticeStore(task: Task, options: NoticeStoreOptions = {}) {
  const logWrites: Array<{ id: string; action: string; outcome?: string; dedupeKey: string; windowMs: number }> = [];
  const auditEvents: Array<{ mutationType: string; target: string; metadata: Record<string, unknown> }> = [];
  const onceResult = options.onceResult ?? "appended";

  const logEntryOnce = vi.fn(async (_id: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => {
    if (onceResult === "throws") throw new Error("log sink down");
    if (onceResult === "hangs") return await new Promise<boolean>(() => undefined);
    logWrites.push({ id: _id, ...input });
    return onceResult === "appended";
  });

  return {
    store: {
      getTask: vi.fn(async () => task),
      updateTask: vi.fn(async () => task),
      updateTaskAtomic: vi.fn(async () => task),
      isBackendMode: vi.fn(() => false),
      recordAgentActivity: vi.fn(async () => undefined),
      logEntry: vi.fn(async () => undefined),
      /*
      FNXC:ReviewVerdictSurface 2026-11-28-09:42 (RUFU-1243):
      The row-only review-wake fallback asks the card's OWN workflow whether its lane is review-class, so the
      harness has to answer that read with the real shipped resolver rather than a stub: no selection means
      `builtin:` default, whose review lane is `in-review` — the same set `isReviewWakeCandidate` uses. A card
      fixture parked in any other lane is therefore provably not a review wake, which is what the P0 regression
      below asserts. Deleting these two keys is the other arm: a store with no selection readers cannot resolve
      the lane vocabulary, and an unresolvable vocabulary fails soft to silence.
      */
      getTaskWorkflowSelection: vi.fn(() => null),
      getTaskWorkflowSelectionAsync: vi.fn(async () => null),
      logEntryOnce,
      recordRunAuditEvent: vi.fn(async (event: { mutationType: string; target: string; metadata: Record<string, unknown> }) => {
        auditEvents.push({ mutationType: event.mutationType, target: event.target, metadata: event.metadata });
      }),
    } as never,
    logWrites,
    auditEvents,
    logEntryOnce,
  };
}

/** The reviewer-run ledger as the injection seam sees it: the row the DISPATCH authority opened. */
function ledgerWith(agentId: string | null, reworkRound?: number) {
  return vi.fn(async () => (agentId ? { reviewerAgentId: agentId, reworkRound } : null));
}

async function injectTool(task: Task, store: never) {
  const tools: Array<{ name: string }> = [];
  await appendHeartbeatReviewVerdictTool({ tools: tools as never, taskStore: store, agentId: REVIEWER, taskId: TASK_ID });
  return tools.map((tool) => tool.name);
}

/* ------------------------------------------------------------------ the two halves are disjoint */

describe("withheld verdict surface narration - a wake that owes a verdict gets the tool, not a notice", () => {
  it("the owed-verdict class produces NO notice at the real injection seam, because it now gets the tool", async () => {
    const task = makeTask([gateRow({ status: "skipped", verdict: null as never, reviewKind: "code" })]);
    const harness = createNoticeStore(task);

    expect(await injectTool(task, harness.store)).toEqual(["fn_record_review_verdict"]);
    expect(harness.logWrites).toEqual([]);
    expect(harness.auditEvents).toEqual([]);
  });
});

/* ------------------------------------------------------------------ AC2: the withheld half names itself */

describe("withheld verdict surface narration - a legitimate withhold is a named durable refusal", () => {
  it("writes one History line naming the class and its owning lane, plus one audit row", async () => {
    const task = alreadyProvenTask();
    const harness = createNoticeStore(task);
    const decision = classifyReviewVerdictSurface(task);
    expect(decision).toEqual({ writable: false, code: "already-proven", owner: "no-verdict-reseed" });

    const result = await recordWithheldReviewVerdictSurface({
      store: harness.store,
      task,
      decision,
      reviewerAgentId: REVIEWER,
      liveRunProbe: ledgerWith(REVIEWER, 2),
    });

    expect(result).toEqual({
      narrated: true,
      code: "already-proven",
      owner: "no-verdict-reseed",
      dedupeKey: withheldVerdictSurfaceDedupeKey(TASK_ID, decision, REVIEWER),
      attemptRound: 2,
    });

    expect(harness.logWrites).toHaveLength(1);
    const write = harness.logWrites[0];
    expect(write.id).toBe(TASK_ID);
    expect(write.action).toContain("already-proven");
    expect(write.action).toContain("no-verdict-reseed");
    expect(write.outcome).toBe("review-verdict-surface:already-proven");
    // The shipped floor is reused, never re-invented as a literal.
    expect(write.windowMs).toBe(WEDGE_RENOTIFY_COOLDOWN_MS);

    expect(harness.auditEvents).toHaveLength(1);
    expect(harness.auditEvents[0].mutationType).toBe("task:review-verdict-surface-withheld");
    expect(harness.auditEvents[0].target).toBe(TASK_ID);
    expect(harness.auditEvents[0].metadata).toEqual({
      taskId: TASK_ID,
      reviewerAgentId: REVIEWER,
      withheldCode: "already-proven",
      ownerCode: "no-verdict-reseed",
      attemptRound: 2,
      attemptRoundSource: "reviewer-run-ledger",
    });
  });

  it("the audit row follows the History append, so the row count is the announced-episode count", async () => {
    const task = alreadyProvenTask();
    const decision = classifyReviewVerdictSurface(task);
    const suppressed = createNoticeStore(task, { onceResult: "duplicate" });

    const result = await recordWithheldReviewVerdictSurface({
      store: suppressed.store,
      task,
      decision,
      reviewerAgentId: REVIEWER,
      liveRunProbe: ledgerWith(REVIEWER),
    });

    expect(result).toEqual({ narrated: false, reason: "write-refused" });
    expect(suppressed.auditEvents).toEqual([]);
  });

  it("repeating the wake inside the window keeps ONE key, so the store's own dedupe is the bound", async () => {
    const task = alreadyProvenTask();
    const decision = classifyReviewVerdictSurface(task);
    const harness = createNoticeStore(task);
    const call = () => recordWithheldReviewVerdictSurface({
      store: harness.store,
      task,
      decision,
      reviewerAgentId: REVIEWER,
      liveRunProbe: ledgerWith(REVIEWER),
    });

    await call();
    await call();

    // Two wakes inside the window ask the store to dedupe the SAME key, so the store's own once-writer is
    // the bound and this seam invents no second ledger of episode state.
    expect(harness.logEntryOnce.mock.calls.map(([, input]) => input.dedupeKey)).toEqual([
      withheldVerdictSurfaceDedupeKey(TASK_ID, decision, REVIEWER),
      withheldVerdictSurfaceDedupeKey(TASK_ID, decision, REVIEWER),
    ]);
    // No growing counter in the key: a key that changed each wake would make every wake a first sighting.
    // Shape-checked (fixed segment count, no timestamp/epoch component) rather than by "no digits", because
    // the task id itself carries digits.
    const key = withheldVerdictSurfaceDedupeKey(TASK_ID, decision, REVIEWER);
    expect(key.split(":")).toEqual([
      "review-verdict-surface-withheld",
      TASK_ID,
      decision.code,
      REVIEWER,
    ]);
    expect(key).not.toMatch(/\d{10,}/);
    // And a different class is a different episode, so a card whose state moved is not silenced by its old notice.
    expect(withheldVerdictSurfaceDedupeKey(TASK_ID, decision, OTHER_REVIEWER))
      .not.toBe(withheldVerdictSurfaceDedupeKey(TASK_ID, decision, REVIEWER));
  });

  it("never narrates a reviewer-run row belonging to a different reviewer as this reviewer's defect", async () => {
    const task = alreadyProvenTask();
    const harness = createNoticeStore(task);

    const result = await recordWithheldReviewVerdictSurface({
      store: harness.store,
      task,
      decision: classifyReviewVerdictSurface(task),
      reviewerAgentId: REVIEWER,
      // The live attempt belongs to somebody else and the row alone does not make this a review wake for us:
      // a verdict is still owed, so the row-only fallback DOES qualify. Pinned explicitly rather than assumed.
      liveRunProbe: ledgerWith(OTHER_REVIEWER),
    });

    expect(result.narrated).toBe(true);
    expect(harness.logWrites).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ step 3: the burned attempt is attributable */

describe("withheld verdict surface narration - the burned attempt is attributed without touching its budget", () => {
  it("names the ledger's own round, so a park after three attempts says which class consumed each one", async () => {
    const task = alreadyProvenTask();
    const decision = classifyReviewVerdictSurface(task);

    const observed: unknown[] = [];
    for (const round of [1, 2, 3]) {
      const harness = createNoticeStore(task);
      await recordWithheldReviewVerdictSurface({
        store: harness.store,
        task,
        decision,
        reviewerAgentId: REVIEWER,
        liveRunProbe: ledgerWith(REVIEWER, round),
      });
      observed.push(harness.auditEvents[0]?.metadata);
    }

    expect(observed.map((row) => (row as { attemptRound: unknown }).attemptRound)).toEqual([1, 2, 3]);
    expect(
      observed.every((row) => (row as { attemptRoundSource: string }).attemptRoundSource === "reviewer-run-ledger"),
    ).toBe(true);
  });

  it("reports an honest absence rather than guessing round 1 when no live ledger row proved one", async () => {
    const task = alreadyProvenTask();
    const harness = createNoticeStore(task);

    const result = await recordWithheldReviewVerdictSurface({
      store: harness.store,
      task,
      decision: classifyReviewVerdictSurface(task),
      reviewerAgentId: REVIEWER,
      // No live attempt row, but the row-only conjuncts still qualify this as a review wake.
      liveRunProbe: ledgerWith(null),
    });

    expect(result).toMatchObject({ narrated: true, attemptRound: null });
    expect(harness.auditEvents[0].metadata).toMatchObject({
      attemptRound: null,
      attemptRoundSource: "row-only-fallback",
    });
  });

  it("attributes the attempt without writing the ledger or its budget", async () => {
    const task = alreadyProvenTask();
    const harness = createNoticeStore(task);
    const probe = ledgerWith(REVIEWER, 3);

    await recordWithheldReviewVerdictSurface({
      store: harness.store,
      task,
      decision: classifyReviewVerdictSurface(task),
      reviewerAgentId: REVIEWER,
      liveRunProbe: probe,
    });

    // The ledger is READ, never mutated, and no task-row write happens at all: this seam reports the burn
    // and leaves RUFU-532's budget and the ledger's close semantics exactly where it found them.
    expect(probe).toHaveBeenCalledTimes(1);
    expect(harness.store.updateTask).not.toHaveBeenCalled();
    expect(harness.store.updateTaskAtomic).not.toHaveBeenCalled();
    expect(harness.logWrites).toHaveLength(1);
    expect(harness.auditEvents).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ AC4: silence stays silence */

describe("withheld verdict surface narration - a designed non-gate stays a designed non-gate", () => {
  const silentCases: Array<{ name: string; task: Task; code: string }> = [
    {
      name: "Plan-Only card (explicit step list without code-review)",
      task: makeTask([gateRow()], { enabledWorkflowSteps: ["plan-review"], reviewLevel: 1 }),
      code: "review-excluded",
    },
    {
      name: "reviewLevel 0 card",
      task: makeTask([gateRow()], { reviewLevel: 0 }),
      code: "review-excluded",
    },
    {
      name: "card declaring No commits expected",
      task: makeTask([gateRow()], { noCommitsExpected: true }),
      code: "no-commits-expected",
    },
  ];

  for (const testCase of silentCases) {
    it(`${testCase.name}: no History line and no audit row`, async () => {
      const harness = createNoticeStore(testCase.task);
      const decision = classifyReviewVerdictSurface(testCase.task);
      expect(decision.code).toBe(testCase.code);

      const result = await recordWithheldReviewVerdictSurface({
        store: harness.store,
        task: testCase.task,
        decision,
        reviewerAgentId: REVIEWER,
        // Even an open reviewer-run attempt must not turn a designed non-gate into noise.
        liveRunProbe: ledgerWith(REVIEWER),
      });

      expect(result).toEqual({ narrated: false, reason: "silent-by-contract" });
      expect(harness.logWrites).toEqual([]);
      expect(harness.auditEvents).toEqual([]);
    });
  }

  it("a card that already has its verdict recorded is not a review wake and says nothing", async () => {
    const task = makeTask([gateRow({ status: "passed", verdict: "APPROVE", reviewInputFingerprint: "d".repeat(40) })]);
    const harness = createNoticeStore(task);

    const result = await recordWithheldReviewVerdictSurface({
      store: harness.store,
      task,
      decision: classifyReviewVerdictSurface(task),
      reviewerAgentId: REVIEWER,
      liveRunProbe: ledgerWith(null),
    });

    expect(result).toEqual({ narrated: false, reason: "not-a-review-wake" });
    expect(harness.logWrites).toEqual([]);
  });

  it("an unreadable reviewer-run ledger falls through to the row-only signal instead of announcing", async () => {
    const task = makeTask([gateRow({ status: "passed", verdict: "APPROVE", reviewInputFingerprint: "e".repeat(40) })]);
    const harness = createNoticeStore(task);

    const result = await recordWithheldReviewVerdictSurface({
      store: harness.store,
      task,
      decision: classifyReviewVerdictSurface(task),
      reviewerAgentId: REVIEWER,
      liveRunProbe: vi.fn(async () => {
        throw new Error("no durable ledger");
      }),
    });

    expect(result).toEqual({ narrated: false, reason: "not-a-review-wake" });
    expect(harness.auditEvents).toEqual([]);
  });
});

/* ------------------------------------------------------------------ P0: only a review wake narrates */

describe("withheld verdict surface narration - an implementation wake is never a review wake", () => {
  /**
   * The shape the code review caught: a card whose graph has not created the `code-review` row yet classifies
   * as the NARRATED `gate-row-absent` class, and its three cheap conjuncts (`!isCodeReviewExcluded`,
   * `hasReviewableWork`, `!hasRecordedCodeReviewVerdict`) are all true of it. Without the review-class-lane
   * conjunct an executor or triage wake bound to it announced a review-lane refusal on a card that had never
   * been in review.
   */
  function neverSeededTask(column: string): Task {
    return makeTask([], { column });
  }

  const implementationLanes = ["todo", "in-progress"] as const;

  for (const column of implementationLanes) {
    it(`a withheld surface on a \`${column}\` card with no reviewer-run row writes NO History line and NO audit row`, async () => {
      const task = neverSeededTask(column);
      const harness = createNoticeStore(task);
      const decision = classifyReviewVerdictSurface(task);
      // The premise of the whole case: this class IS one the engine narrates on a review wake.
      expect(decision).toEqual({ writable: false, code: "gate-row-absent", owner: "merge-gate-seed" });

      const result = await recordWithheldReviewVerdictSurface({
        store: harness.store,
        task,
        decision,
        reviewerAgentId: REVIEWER,
        liveRunProbe: ledgerWith(null),
      });

      expect(result).toEqual({ narrated: false, reason: "not-a-review-wake" });
      expect(harness.logWrites).toEqual([]);
      expect(harness.auditEvents).toEqual([]);
    });
  }

  it("the same withheld class on a card in a review-class lane still writes exactly ONE of each", async () => {
    // The positive control: the lane conjunct is what differs, so it must not silence the real defect class.
    const task = neverSeededTask("in-review");
    const harness = createNoticeStore(task);

    const result = await recordWithheldReviewVerdictSurface({
      store: harness.store,
      task,
      decision: classifyReviewVerdictSurface(task),
      reviewerAgentId: REVIEWER,
      liveRunProbe: ledgerWith(null),
    });

    expect(result).toMatchObject({ narrated: true, code: "gate-row-absent", owner: "merge-gate-seed" });
    expect(harness.logWrites).toHaveLength(1);
    expect(harness.auditEvents).toHaveLength(1);
  });

  it("an already-proven withhold on an implementation-lane card stays silent too, not just a never-seeded one", async () => {
    const task = alreadyProvenTask();
    task.column = "in-progress";
    const harness = createNoticeStore(task);

    const result = await recordWithheldReviewVerdictSurface({
      store: harness.store,
      task,
      decision: classifyReviewVerdictSurface(task),
      reviewerAgentId: REVIEWER,
      liveRunProbe: ledgerWith(null),
    });

    expect(result).toEqual({ narrated: false, reason: "not-a-review-wake" });
    expect(harness.logWrites).toEqual([]);
    expect(harness.auditEvents).toEqual([]);
  });

  it("a live reviewer-run row naming THIS reviewer still narrates outside a review lane, because it is direct dispatch evidence", async () => {
    // Signal (a) is not corroborated by the lane: the ledger row IS the proof a reviewer was dispatched.
    const task = neverSeededTask("in-progress");
    const harness = createNoticeStore(task);

    const result = await recordWithheldReviewVerdictSurface({
      store: harness.store,
      task,
      decision: classifyReviewVerdictSurface(task),
      reviewerAgentId: REVIEWER,
      liveRunProbe: ledgerWith(REVIEWER, 1),
    });

    expect(result).toMatchObject({ narrated: true, attemptRound: 1 });
    expect(harness.logWrites).toHaveLength(1);
  });

  it("an unresolvable lane vocabulary fails soft to silence rather than announcing on every lane", async () => {
    const task = neverSeededTask("in-review");
    const harness = createNoticeStore(task);
    const storeWithoutWorkflow = Object.fromEntries(
      Object.entries(harness.store as Record<string, unknown>).filter(
        ([key]) => !key.startsWith("getTaskWorkflowSelection"),
      ),
    );

    const result = await recordWithheldReviewVerdictSurface({
      store: storeWithoutWorkflow as never,
      task,
      decision: classifyReviewVerdictSurface(task),
      reviewerAgentId: REVIEWER,
      liveRunProbe: ledgerWith(null),
    });

    expect(result).toEqual({ narrated: false, reason: "not-a-review-wake" });
    expect(harness.logWrites).toEqual([]);
    expect(harness.auditEvents).toEqual([]);
  });

  it("a lane read that throws is contained the same way, so a broken workflow read cannot make the wake noisy", async () => {
    const task = neverSeededTask("in-review");
    const harness = createNoticeStore(task);

    const result = await recordWithheldReviewVerdictSurface({
      store: harness.store,
      task,
      decision: classifyReviewVerdictSurface(task),
      reviewerAgentId: REVIEWER,
      liveRunProbe: ledgerWith(null),
      laneProbe: vi.fn(async () => {
        throw new Error("workflow read down");
      }) as never,
    });

    expect(result).toEqual({ narrated: false, reason: "not-a-review-wake" });
    expect(harness.logWrites).toEqual([]);
  });

  it("the real injection seam writes nothing for an executor wake and one line for the review wake", async () => {
    // End-to-end at the call site the P0 named: `appendHeartbeatReviewVerdictTool` runs on every task-scoped
    // wake, so the silence must survive the seam and not only the helper.
    for (const [column, expectedWrites] of [["in-progress", 0], ["in-review", 1]] as const) {
      const task = neverSeededTask(column);
      const harness = createNoticeStore(task);
      const tools: Array<{ name: string }> = [];

      await appendHeartbeatReviewVerdictTool({
        tools: tools as never,
        taskStore: harness.store as never,
        agentId: REVIEWER,
        taskId: TASK_ID,
      });

      expect(tools.map((tool) => tool.name), column).toEqual([]);
      expect(harness.logWrites, column).toHaveLength(expectedWrites);
      expect(harness.auditEvents, column).toHaveLength(expectedWrites);
    }
  });
});

/* ------------------------------------------------------------------ telemetry cannot own the wake */

describe("withheld verdict surface narration - a hostile log sink costs a notice, never a wake", () => {
  it("a log sink that throws does not reject the caller and writes no audit row", async () => {
    const task = alreadyProvenTask();
    const harness = createNoticeStore(task, { onceResult: "throws" });

    const result = await recordWithheldReviewVerdictSurface({
      store: harness.store,
      task,
      decision: classifyReviewVerdictSurface(task),
      reviewerAgentId: REVIEWER,
      liveRunProbe: ledgerWith(REVIEWER),
    });

    expect(result).toEqual({ narrated: false, reason: "write-refused" });
    expect(harness.auditEvents).toEqual([]);
  });

  it("a log sink that never settles is cut off by the write's own bound", async () => {
    vi.useFakeTimers();
    try {
      const task = alreadyProvenTask();
      const harness = createNoticeStore(task, { onceResult: "hangs" });
      const settled: Array<{ narrated: boolean }> = [];

      const attempt = recordWithheldReviewVerdictSurface({
        store: harness.store,
        task,
        decision: classifyReviewVerdictSurface(task),
        reviewerAgentId: REVIEWER,
        liveRunProbe: ledgerWith(REVIEWER),
      }).then((outcome) => {
        settled.push(outcome);
      });

      await vi.advanceTimersByTimeAsync(2_001);
      await attempt;

      expect(settled).toEqual([{ narrated: false, reason: "write-refused" }]);
      expect(harness.auditEvents).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the injection seam survives a store with no once-writer at all", async () => {
    const task = alreadyProvenTask();
    const harness = createNoticeStore(task);
    const storeWithoutOnce = Object.fromEntries(
      Object.entries(harness.store as Record<string, unknown>).filter(([key]) => key !== "logEntryOnce"),
    );

    await expect(injectTool(task, storeWithoutOnce as never)).resolves.toEqual([]);
  });
});

/* ------------------------------------------------------------------ the sentence itself */

describe("withheld verdict surface narration - the History sentence is bounded prose", () => {
  it("names the class and the lane and prescribes no repair command to an agent that cannot perform one", () => {
    const line = withheldVerdictSurfaceHistoryLine(classifyReviewVerdictSurface(alreadyProvenTask()));
    expect(line).toContain("already-proven");
    expect(line).toContain("no-verdict-reseed");
    expect(line).not.toContain("$");
    expect(line).not.toMatch(/git |pnpm |fn task /);
    expect(line.split("\n")).toHaveLength(1);
  });
});
