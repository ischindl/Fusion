import { describe, expect, it } from "vitest";
import type { Task, WorkflowWorkItem } from "@fusion/core";

import {
  DUE_PLANNING_CONTINUATION_BATCH_LIMIT,
  WORKFLOW_CONTINUATION_POLL_MS,
  drainDuePlanningContinuations,
} from "../runtimes/in-process-runtime.js";
import { CLAIM_REFUSAL_DEFER_MS } from "../runtimes/planning-continuation-accounting.js";

/*
FNXC:DrainWindowFairness 2026-12-07-00:00 (RUFU-826):
RUFU-812/RUFU-862 named the starvation mechanism (a FIFO `limit 20` due window advances only when an
examined row leaves the due set, so a row that is examined but not moved re-fills a window slot every
poll) and RUFU-1069 generalized the fix: every non-dispatch arm of the drain stamps its OWN row and
the loop keeps going, so a refused head cannot end the pass. This file pins the operator-facing
consequence the RUFU-826 measurement demanded, in the shape the measurement proved: a cohort LARGER
than the window whose head is refused must still let the rows behind it drain, with no capacity
involved (the live board measured ZERO `task:plan-admission-throttled` rows in 3 h, so the refused
arm pinned here is the per-row `refused-claim`, never `deferred-capacity` — a capacity refusal
deliberately latches the window and is RUFU-679/RUFU-393's surface, not this test's).

The harness mirrors the store's own due predicate (a live `retryAfter` removes a row from the window)
and claims dispatched rows out of the due set the way a real claim does, so "the rows behind drain"
is proven through the window itself, not by asserting a callback fired.
*/

const PASS_1 = Date.parse("2026-12-07T00:00:00.000Z");
const STALE = new Date(PASS_1 - 81 * 24 * 3600_000).toISOString();

/** Cohort size: strictly larger than the FIFO window, like the measured 55-row board cohort. */
const COHORT_SIZE = DUE_PLANNING_CONTINUATION_BATCH_LIMIT + 10;

function task(id: string): Task {
  return {
    id,
    title: `Continuation ${id}`,
    description: "Armed Plan Review continuation",
    column: "todo",
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: STALE,
    updatedAt: STALE,
  } as Task;
}

function planReviewItem(taskId: string, createdAt: string): WorkflowWorkItem {
  return {
    id: `wi-${taskId}`,
    runId: `run-${taskId}`,
    taskId,
    nodeId: "plan-review",
    nodeInstanceId: "plan-review",
    kind: "task",
    state: "runnable",
    attempt: 0,
    retryAfter: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    lastError: null,
    blockedReason: null,
    waitReason: "planning",
    createdAt,
    updatedAt: STALE,
  } as WorkflowWorkItem;
}

/** Mirrors `listDueWorkflowWorkItems`: due means a past `retryAfter` and an expired lease, FIFO by age. */
function dueStore(items: WorkflowWorkItem[], limit = DUE_PLANNING_CONTINUATION_BATCH_LIMIT) {
  const rows = new Map(items.map((item) => [item.id, { ...item }]));
  const stamped: Array<{ itemId: string; retryAfter: string }> = [];
  let nowMs = PASS_1;
  return {
    rows,
    stamped,
    setNow(value: number) {
      nowMs = value;
    },
    listDue: async () =>
      [...rows.values()]
        .filter((row) => (row.state === "runnable" || row.state === "retrying")
          && (row.retryAfter === null || Date.parse(row.retryAfter) <= nowMs)
          && (row.leaseExpiresAt === null || Date.parse(row.leaseExpiresAt) <= nowMs))
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
        .slice(0, limit)
        .map((row) => ({ ...row })),
    getTask: async (taskId: string) => task(taskId),
    /** The runtime's deferral is a compare-and-set on the listed state. */
    defer: async ({ itemId, retryAfter }: { itemId: string; expectedState: string; retryAfter: string }) => {
      const row = rows.get(itemId);
      if (!row) return;
      row.retryAfter = retryAfter;
      stamped.push({ itemId, retryAfter });
    },
    cancelOrphan: async () => undefined,
    nowMs: () => nowMs,
    warn: () => undefined,
  };
}

describe("a refused head cannot stall a cohort larger than the drain window (RUFU-826)", () => {
  it("drains every row behind a per-row refusal within bounded passes", async () => {
    // Cohort strictly larger than the window, FIFO by age: the head is the oldest row.
    const rows = Array.from({ length: COHORT_SIZE }, (_, index) =>
      planReviewItem(`RUFU-8${26 + index}`, new Date(PASS_1 - (COHORT_SIZE - index) * 3600_000).toISOString()),
    );
    const [head, ...rest] = rows;
    const store = dueStore(rows);
    const dispatched: string[] = [];

    const runPass = () => drainDuePlanningContinuations({
      listDue: store.listDue,
      getTask: store.getTask,
      resolveTerminalColumns: async () => new Set(["done"]),
      isPlannerLive: () => false,
      cancelOrphan: store.cancelOrphan,
      defer: store.defer,
      dispatch: async (_task, item) => {
        if (item.id === head!.id) {
          // The per-row refusal arm the RUFU-826 measurement isolated: this row could not be claimed
          // right now, for a reason that belongs to the row, not to the board.
          return "refused-claim";
        }
        // A real dispatch claims the row out of the due set; the fake claims it the same way.
        const row = store.rows.get(item.id)!;
        row.state = "running";
        row.leaseOwner = "executor:claim";
        dispatched.push(item.id);
        return "dispatched";
      },
      nowMs: store.nowMs,
      warn: () => undefined,
    });

    // Pass 1: the window holds the head plus the first BATCH_LIMIT-1 rows. The refusal must NOT end
    // the pass — every row behind the head inside the window is examined and claimed.
    await runPass();
    expect(dispatched).toHaveLength(DUE_PLANNING_CONTINUATION_BATCH_LIMIT - 1);
    expect(dispatched).not.toContain(head!.id);

    // The refused head leaves the due window under its OWN row bound, not a capacity horizon.
    expect(store.stamped.map((s) => s.itemId)).toContain(head!.id);
    expect(Date.parse(store.stamped.find((s) => s.itemId === head!.id)!.retryAfter))
      .toBe(PASS_1 + CLAIM_REFUSAL_DEFER_MS);
    // A refusal is not a hold: the row stays runnable and board-visible.
    expect(store.rows.get(head!.id)!.state).toBe("runnable");

    // Pass 2, one poll later and still inside the refusal horizon: the head is out of the window, so
    // the batch now leads with the rows the first pass never reached (ranks past the limit).
    store.setNow(PASS_1 + WORKFLOW_CONTINUATION_POLL_MS);
    await runPass();
    expect(dispatched).toHaveLength(COHORT_SIZE - 1);
    for (const row of rest) {
      expect(dispatched).toContain(row.id);
    }
    expect(dispatched).not.toContain(head!.id);
  });
});