/*
FNXC:MergeLaneEvidence 2026-12-16-10:36 (RUFU-1289):
The AI merge lane consumed a whole budget while producing zero rows on the activity wire. These tests
pin the enrollment half of the fix at the core seam: the new `merge:step` member exists, its declared
metadata uses only the permitted value-spec kinds (no `generatedId` — a task id shaped outside the
narrow allow-list would be silently dropped by the sanitizer, erasing the identity the row carries),
and the one-line summary renders for the new type instead of failing the compile-time Record.
*/
import { describe, expect, it } from "vitest";
import {
  AGENT_ACTIVITY_EVENT_TYPES,
  AGENT_ACTIVITY_METADATA_SCHEMA,
  AGENT_ACTIVITY_MERGE_STEPS,
  AGENT_ACTIVITY_MERGE_STEP_OUTCOMES,
  isAgentActivityEventType,
} from "../types/agents/agents.js";
import { formatAgentActivitySummary, sanitizeAgentActivityMetadata } from "../task-store/agent-activity-outbox.js";

describe("merge:step activity event (RUFU-1289)", () => {
  it("enrolls merge:step in the closed enum and accepts it through the type guard", () => {
    expect(AGENT_ACTIVITY_EVENT_TYPES).toContain("merge:step");
    expect(isAgentActivityEventType("merge:step")).toBe(true);
  });

  it("declares only permitted metadata kinds — no generatedId key", () => {
    const schema = AGENT_ACTIVITY_METADATA_SCHEMA["merge:step"];
    const kinds = new Set(Object.values(schema).map((spec) => spec.kind));
    expect(kinds.has("generatedId")).toBe(false);
    for (const kind of kinds) {
      expect(["enum", "count", "boolean", "sha"]).toContain(kind);
    }
    expect(Object.keys(schema).sort()).toEqual(["attempt", "landed", "outcome", "sha", "step"]);
  });

  it("sanitizes a full merge:step row and collapses unknown values to the fallbacks", () => {
    const cleaned = sanitizeAgentActivityMetadata("merge:step", {
      step: "land-proof",
      outcome: "passed",
      attempt: 2,
      landed: true,
      sha: "abc1234def",
    });
    expect(cleaned).toEqual({ step: "land-proof", outcome: "passed", attempt: 2, landed: true, sha: "abc1234def" });

    const collapsed = sanitizeAgentActivityMetadata("merge:step", {
      step: "freeform prose from a producer bug",
      outcome: "also prose",
      attempt: -1,
      sha: "not-a-sha with spaces",
    });
    // Enum fallbacks collapse; a bad count and a bad sha are dropped, never persisted as prose.
    expect(collapsed).toEqual({ step: "unlisted", outcome: "unlisted" });
  });

  it("covers the closed step and outcome vocabularies", () => {
    expect(AGENT_ACTIVITY_MERGE_STEPS).toEqual(["clean-room", "dependency-sync", "apply", "conflict-arbitration", "land-proof", "unlisted"]);
    expect(AGENT_ACTIVITY_MERGE_STEP_OUTCOMES).toEqual(["started", "passed", "failed", "blocked", "unavailable", "unlisted"]);
  });

  it("renders a merge-stage summary instead of failing or falling through", () => {
    expect(formatAgentActivitySummary({ type: "merge:step", agentId: "merger", taskId: "RUFU-1289" }))
      .toBe("merger stepped merge RUFU-1289");
    expect(formatAgentActivitySummary({ type: "merge:step", agentId: "merger", taskId: undefined }))
      .toBe("merger stepped merge");
  });
});