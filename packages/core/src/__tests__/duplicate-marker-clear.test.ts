import { describe, expect, it } from "vitest";

import {
  TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION as ACTION_SOURCE,
  buildMarkerClearedReplanTaskPatch as PATCH_SOURCE,
  buildKeepDuplicateClearFeedback as FEEDBACK_SOURCE,
} from "../duplicates/duplicate-marker-clear.js";
import {
  TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION,
  buildMarkerClearedReplanTaskPatch,
  buildKeepDuplicateClearFeedback,
} from "../index.js";
import {
  TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION as TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION_GATE,
  buildMarkerClearedReplanTaskPatch as buildMarkerClearedReplanTaskPatch_GATE,
  buildKeepDuplicateClearFeedback as buildKeepDuplicateClearFeedback_GATE,
} from "../index.gate.js";

/*
FNXC:DuplicateKeepReplan 2026-12-18-18:40 (RUFU-709):
The marker-clear contract is the single sanctioned patch shape every Keep writer applies (dashboard
route, triage clearDuplicateMarkerForReplan, self-healing Keep-acknowledged recovery). These unit
tests pin the contract itself; the route tests pin that the route applies it.

The both-barrels identity pin copies the shape agent-pause-reasons.test.ts establishes: the
`engine-core` merge-gate vitest project aliases @fusion/core to the GATE bundle, and triage.ts /
self-healing.ts are in that lane, so a gate-barrel omission resolves these builders as `undefined`
at runtime there while every ordinary run stays green. Identity (`.toBe`), not just "both exist":
the barrels must re-export the SAME module instance.
*/

describe("marker-clear builder contract (RUFU-709)", () => {
  it("buildMarkerClearedReplanTaskPatch releases to needs-replan, never status:null", () => {
    const patch = buildMarkerClearedReplanTaskPatch("FN-1000");
    expect(patch.status).toBe("needs-replan");
    expect(patch.status).not.toBeNull();
    expect(patch.error).toBeNull();
    expect(patch.paused).toBe(false);
    expect(patch.pausedReason).toBeNull();
  });

  it("increments duplicateMarkerClearCount from the prior count", () => {
    expect(buildMarkerClearedReplanTaskPatch("FN-1000").sourceMetadataPatch.duplicateMarkerClearCount).toBe(1);
    expect(buildMarkerClearedReplanTaskPatch("FN-1000", 2).sourceMetadataPatch.duplicateMarkerClearCount).toBe(3);
  });

  it("carries the canonical pointer with an id and OMITS it with null (never stores a null field)", () => {
    const withId = buildMarkerClearedReplanTaskPatch("FN-1000");
    expect(withId.sourceMetadataPatch).toMatchObject({
      nearDuplicateOf: "FN-1000",
      nearDuplicateScore: 1,
      duplicateSource: "triage-marker",
      nearDuplicateDismissed: true,
      duplicateMarkerClearCount: 1,
    });

    const withoutId = buildMarkerClearedReplanTaskPatch(null);
    // Key absence, not null values: the sourceMetadataPatch merge stores null LITERALLY instead of
    // deleting the key, which would pin the card to a nonexistent canonical.
    expect("nearDuplicateOf" in withoutId.sourceMetadataPatch).toBe(false);
    expect("nearDuplicateScore" in withoutId.sourceMetadataPatch).toBe(false);
    expect(withoutId.sourceMetadataPatch).toMatchObject({
      duplicateSource: "triage-marker",
      nearDuplicateDismissed: true,
      duplicateMarkerClearCount: 1,
    });
  });

  it("keeps the with-id feedback sentence byte-identical and the null form id-free", () => {
    expect(buildKeepDuplicateClearFeedback("FN-1")).toBe(
      "Duplicate marker for FN-1 was cleared (Keep / keep-acknowledged). Write a full PROMPT.md for this work. Do not re-emit DUPLICATE: FN-1.",
    );
    const nullForm = buildKeepDuplicateClearFeedback(null);
    expect(nullForm).not.toMatch(/[A-Z]+-\d+/);
    expect(nullForm).toContain("PROMPT.md");
    expect(nullForm).toContain("Do not re-emit");
  });

  it("exposes the action literal, builders, and gate barrel as one module instance", () => {
    // The literal is what triage's isReplan feedback scanner matches; a rename silently strips the
    // planner's instruction, so it is pinned as a constant, not restated at call sites.
    expect(TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION).toBe("Duplicate marker cleared for re-specification");
    expect(TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION_GATE).toBe(TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION);
    expect(TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION).toBe(ACTION_SOURCE);
    expect(buildMarkerClearedReplanTaskPatch_GATE).toBe(buildMarkerClearedReplanTaskPatch);
    expect(buildMarkerClearedReplanTaskPatch).toBe(PATCH_SOURCE);
    expect(buildKeepDuplicateClearFeedback_GATE).toBe(buildKeepDuplicateClearFeedback);
    expect(buildKeepDuplicateClearFeedback).toBe(FEEDBACK_SOURCE);
  });
});