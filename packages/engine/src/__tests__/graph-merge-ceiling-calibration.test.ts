import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
/*
FNXC:MergeLatency 2026-12-02-02:09:
The graph merge node's wait ceiling was a local `30 * 60 * 1000` in EACH of the two merge surfaces,
and it sat below the measured duration of the work it bounds: of 427 landed AI-merge attempts in a
14-day window the median took 2 362 s (39 min) and 258 (60 %) exceeded 30 minutes, while 107 `merge`
work items died at a hard floor of 1 802 s with no failure between 1 580 s and 1 802 s — a timer, not
merge work. Each death burned a `mergeRetries` unit and re-enqueued the card behind the same
congestion, which is the latency the operator experiences as "merging takes forever".

This guard keeps the two properties that made the bug invisible:
1. ONE ceiling. A second literal is how the two surfaces drifted apart once already, and a drift
   guard is a code-construct scan, not a prose assertion.
2. CEILING > measured pass. A wait bound below the median work it bounds cannot discriminate a
   wedged requester from a progressing one, so re-arming it downward is a regression, not a tuning
   knob. The measured figure lives in `GRAPH_MERGE_CALIBRATION` and must move only with new data.
*/
import { GRAPH_MERGE_CALIBRATION, GRAPH_MERGE_TIMEOUT_MS } from "../merge/graph-merge-ceiling.js";

/** Both merge surfaces must race the SAME imported constant. */
const MERGE_SURFACES = [
  join("src", "executor", "create-authoritative-workflow-primitives.ts"),
  join("src", "executor", "create-authoritative-workflow-seams.ts"),
] as const;

const readSurface = (rel: string): string => readFileSync(join(process.cwd(), rel), "utf-8");

describe("graph merge wait ceiling calibration", () => {
  it("is declared exactly once, outside either merge surface", () => {
    for (const rel of MERGE_SURFACES) {
      const source = readSurface(rel);
      expect(source, `${rel} must not author its own ceiling`).not.toMatch(/const\s+GRAPH_MERGE_TIMEOUT_MS\s*=/);
      expect(source, `${rel} must import the shared ceiling`).toContain(
        'import { GRAPH_MERGE_TIMEOUT_MS } from "../merge/graph-merge-ceiling.js"',
      );
      expect(source).toContain("GRAPH_MERGE_TIMEOUT_MS");
    }
  });

  it("stays above the measured merge pass it bounds", () => {
    const measuredPassMs = GRAPH_MERGE_CALIBRATION.measuredMedianMergePassS * 1000;
    expect(GRAPH_MERGE_TIMEOUT_MS).toBeGreaterThan(measuredPassMs);
    expect(GRAPH_MERGE_TIMEOUT_MS).toBeGreaterThan(GRAPH_MERGE_CALIBRATION.previousCeilingMs);
  });

  it("does not lengthen how long a hard cancel takes to collapse the node", async () => {
    /*
    The ceiling is only ever a `setTimeout` raced AGAINST the graph's own AbortSignal, so a longer
    value must not change cancel latency. This asserts the structural half of that: the primitive
    links the graph signal into the merge signal and races cancellation separately, so the ceiling
    can never be what a cancelled card waits on.
    */
    const source = readSurface(MERGE_SURFACES[0]);
    expect(source).toContain("AbortSignal.any([ctx.signal, controller.signal])");
    expect(source).toContain('ctx.signal.addEventListener("abort", onGraphAbort');
    expect(source).toContain("Promise.race([deps.mergeRequester(");
  });
});
