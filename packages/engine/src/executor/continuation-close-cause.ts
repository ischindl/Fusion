/*
FNXC:ContinuationCloseCause 2026-12-07-19:10 (RUFU-1294):
`closeContinuation` in `executor/execute-workflow-graph.ts` used to derive `lastError` from the graph
DISPOSITION alone, so a reviewer's ordinary `REVISE` verdict and a dispatch that died before producing
anything reportable wrote the byte-identical `workflow-continuation-failed` row. Measured consequence:
14,403 failed `code-review` rows across 86 cards all carried the same literal, so "how many times did
review fail on this card" was unanswerable from the store, and a bound keyed on the literal would have
fired on healthy operation (RUFU-610 had to add a "was it reported" filter for exactly this conflation).

The label is now derived from the CAUSE the run left in its own graph context: the executor maps a
required REVISE to `{ outcome: "failure", value: "REVISE" }` and records it as `node:<id>:value`, so a
verdict-bearing refusal is distinguishable at the close site without re-reading the database. The three
closes stay distinguishable: a verdict-bearing refusal, a genuine death, and an interpreter that could
not own the task at all (`fell-back`). Historical rows keep the old value; no migration relabels them.

The literals live in this LEAF module, imported with no edges of their own, because both consumers —
`closeContinuation` (executor) and the two dispatch-death charge sets (merge modules) — must read the
SAME exported literal the writer writes (the RefusalOwnership rule), and a merge-side import of the
executor module would close an initialization cycle through `workflow-graph-executor.ts`.
*/
export const CONTINUATION_CLOSE_LAST_ERROR = {
  /** The run reached a terminal state without producing anything reportable — a dispatch death. */
  DEATH: "workflow-continuation-failed",
  /** The run ended on an authored reviewer verdict (e.g. a required REVISE). A verdict, not a death. */
  VERDICT_REFUSAL: "workflow-continuation-verdict-refusal",
  /** The interpreter could not (or did not) own this task; the graph never resolved it. */
  GRAPH_UNRESOLVED: "workflow-continuation-graph-unresolved",
} as const;

export type ContinuationCloseCause =
  (typeof CONTINUATION_CLOSE_LAST_ERROR)[keyof typeof CONTINUATION_CLOSE_LAST_ERROR];

/*
The verdict vocabulary a failed node can record as its `node:<id>:value`. Approve-shaped values never produce
a failure outcome in normal traversal, but the scan accepts the whole authored-verdict vocabulary so a
close can never be misread as a death because the verdict was rendered with notes.
*/
const AUTHORED_VERDICT_VALUES = new Set(["REVISE", "APPROVE", "APPROVE_WITH_NOTES", "CLOSE_NO_OP"]);

/**
 * Pure cause classifier for a failed continuation close: `verdict-refusal` when any visited node recorded a
 * failed outcome whose value is an authored verdict, `death` otherwise. Reads only the run's own context —
 * no store, no clock — so two consecutive closes of the same cause produce labels that differ only by cause,
 * never by timing (RUFU-1294 Step 2 T4).
 */
export function classifyContinuationCloseCause(
  context: Record<string, unknown> | undefined,
): "verdict-refusal" | "death" {
  if (!context) return "death";
  for (const [key, value] of Object.entries(context)) {
    if (!key.startsWith("node:") || !key.endsWith(":outcome") || value !== "failure") continue;
    const nodeValue = context[`${key.slice(0, -":outcome".length)}:value`];
    if (typeof nodeValue === "string" && AUTHORED_VERDICT_VALUES.has(nodeValue)) return "verdict-refusal";
  }
  return "death";
}