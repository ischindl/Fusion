/*
FNXC:ContinuationCloseCause 2026-12-07-19:10 (RUFU-1294):
The store census this card was filed against: 14,403 failed `code-review` continuation rows across 86 cards,
ALL carrying the same `last_error = 'workflow-continuation-failed'`, because `closeContinuation` derived the
label from the graph disposition alone and `workflow-graph-executor.ts` maps a required REVISE verdict to
`{ outcome: "failure", value: "REVISE" }` — the byte-identical row a genuine dispatch death leaves. So
"how many times did review fail on this card" was unanswerable from the store, and any bound keyed on the
literal would fire on ordinary review operation.

The fix derives the label from the CAUSE the run left in its own graph context. This file pins the three
distinguishable closes (T1-T3), the cause-only stability of the derivation (T4), and the census consequence
(T5): a mixed fixture's chargeable-death counter must disagree with BOTH the raw failed-row count and the
verdict-bearing count, so a future reader cannot re-derive a review-failure count from a `failed` state alone.
*/
import { describe, expect, it } from "vitest";
import type { TaskStore, WorkflowWorkItem } from "@fusion/core";

import {
  CONTINUATION_CLOSE_LAST_ERROR,
  classifyContinuationCloseCause,
} from "../executor/continuation-close-cause.js";
import { POST_MERGE_DISPATCH_DEATH_LAST_ERRORS } from "../merge/post-merge-gate-reseed.js";
import {
  PRE_MERGE_DISPATCH_DEATH_LAST_ERRORS,
  countUnreportedPreMergeGateDispatches,
  preMergeGateReseedRunIdPrefixes,
} from "../merge/pre-merge-gate-reseed.js";

type GateWorkItem = Awaited<ReturnType<TaskStore["listWorkflowWorkItemsForTask"]>>[number];

const TASK_ID = "RUFU-1294";
const GATE_ID = "code-review";
const BASE_MS = Date.parse("2026-12-01T00:00:00.000Z");
const MINUTE_MS = 60_000;

/*
The context shape the real executor leaves for a required-gate REVISE: `workflow-graph-executor.ts` records
`node:<id>:outcome = "failure"` and `node:<id>:value = "REVISE"` (the pre-merge gate mapping produces
`{ outcome: "failure", value: "REVISE" }`), so the close site can read the verdict without a store read.
*/
function reviseRunContext(): Record<string, unknown> {
  return {
    "node:code-review:outcome": "failure",
    "node:code-review:value": "REVISE",
    "node:parse:outcome": "success",
  };
}

/*
A genuine pre-callback dispatch death: the run failed with no authored verdict and no gate report — the
executor records the failure value ("exception"/"aborted"/transport prose), never a verdict token.
*/
function deathRunContext(): Record<string, unknown> {
  return {
    "node:code-review:outcome": "failure",
    "node:code-review:value": "exception",
    "node:parse:outcome": "success",
  };
}

function reseedItem(index: number, lastError: string | null): GateWorkItem {
  const prefix = preMergeGateReseedRunIdPrefixes(TASK_ID, GATE_ID)[0]!;
  return {
    id: `wi-${index}`,
    taskId: TASK_ID,
    nodeId: GATE_ID,
    kind: "task",
    state: "failed",
    attempt: 0,
    lastError,
    runId: `${prefix}${index}`,
    createdAt: new Date(BASE_MS + index * MINUTE_MS).toISOString(),
    updatedAt: new Date(BASE_MS + index * MINUTE_MS).toISOString(),
  } as unknown as GateWorkItem;
}

describe("continuation close cause (RUFU-1294 Step 2)", () => {
  it("T1: a verdict-bearing REVISE close produces the verdict-refusal label and is NOT a death-set member", () => {
    expect(classifyContinuationCloseCause(reviseRunContext())).toBe("verdict-refusal");
    const label = CONTINUATION_CLOSE_LAST_ERROR.VERDICT_REFUSAL;
    expect(label).not.toBe(CONTINUATION_CLOSE_LAST_ERROR.DEATH);
    expect([...POST_MERGE_DISPATCH_DEATH_LAST_ERRORS]).not.toContain(label);
    expect([...PRE_MERGE_DISPATCH_DEATH_LAST_ERRORS]).not.toContain(label);
  });

  it("T2: a non-success close carrying no verdict produces the death label, IS a death-set member, and still charges", () => {
    expect(classifyContinuationCloseCause(deathRunContext())).toBe("death");
    const label = CONTINUATION_CLOSE_LAST_ERROR.DEATH;
    expect([...POST_MERGE_DISPATCH_DEATH_LAST_ERRORS]).toContain(label);
    expect([...PRE_MERGE_DISPATCH_DEATH_LAST_ERRORS]).toContain(label);
    // The unreported-dispatch charge still fires on a real death row this seam created.
    const chargeable = reseedItem(0, label);
    expect(countUnreportedPreMergeGateDispatches([chargeable], TASK_ID, GATE_ID, BASE_MS - MINUTE_MS)).toBe(1);
  });

  it("T3: a fell-back close is distinguishable from both the death and the verdict-refusal label", () => {
    // `fell-back` never carries a run context (the interpreter did not own the task); the call site stamps
    // the explicit cause, so the classifier's two answers can never produce it.
    expect(classifyContinuationCloseCause(undefined)).toBe("death");
    const fallback = CONTINUATION_CLOSE_LAST_ERROR.GRAPH_UNRESOLVED;
    expect(fallback).not.toBe(CONTINUATION_CLOSE_LAST_ERROR.DEATH);
    expect(fallback).not.toBe(CONTINUATION_CLOSE_LAST_ERROR.VERDICT_REFUSAL);
    // A verdict-less death context never derives the fallback label from context alone.
    expect(classifyContinuationCloseCause(deathRunContext())).not.toBe("verdict-refusal");
  });

  it("T4: two consecutive closes of the same cause produce labels that differ only by cause, never by timing", () => {
    const first = classifyContinuationCloseCause(reviseRunContext());
    const second = classifyContinuationCloseCause(reviseRunContext());
    expect(second).toBe(first);
    const deathFirst = classifyContinuationCloseCause(deathRunContext());
    const deathSecond = classifyContinuationCloseCause(deathRunContext());
    expect(deathSecond).toBe(deathFirst);
    expect(second).not.toBe(deathFirst);
  });

  it("T5: on a mixed fixture the chargeable-death counter disagrees with both the raw failed count and the verdict count", () => {
    const rows = [
      reseedItem(0, CONTINUATION_CLOSE_LAST_ERROR.DEATH),
      reseedItem(1, CONTINUATION_CLOSE_LAST_ERROR.DEATH),
      reseedItem(2, CONTINUATION_CLOSE_LAST_ERROR.VERDICT_REFUSAL),
      reseedItem(3, CONTINUATION_CLOSE_LAST_ERROR.VERDICT_REFUSAL),
      reseedItem(4, CONTINUATION_CLOSE_LAST_ERROR.VERDICT_REFUSAL),
    ];
    const charged = countUnreportedPreMergeGateDispatches(rows, TASK_ID, GATE_ID, BASE_MS - MINUTE_MS);
    const rawFailedRows = rows.length;
    const verdictBearingRows = rows.filter((row) => row.lastError === CONTINUATION_CLOSE_LAST_ERROR.VERDICT_REFUSAL).length;
    expect(charged).toBe(2);
    expect(charged).not.toBe(rawFailedRows);
    expect(charged).not.toBe(verdictBearingRows);
  });

  it("keeps the historical ambiguous label chargeable so pre-change rows do not become invisible", () => {
    // Historical rows still carry the plain literal; the death set must keep catching them (RUFU-610's
    // report filter remains load-bearing for history even though NEW verdict-bearing rows carry their own label).
    expect([...POST_MERGE_DISPATCH_DEATH_LAST_ERRORS]).toContain("workflow-continuation-failed");
    expect([...PRE_MERGE_DISPATCH_DEATH_LAST_ERRORS]).toContain("workflow-continuation-failed");
  });
});