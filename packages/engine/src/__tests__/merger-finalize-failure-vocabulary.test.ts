import { describe, expect, it } from "vitest";
import { __testOnlyClassifyMergeFinalizeFailureReason as classifyFailureReason } from "../merger.js";

describe("merge finalize failure vocabulary", () => {
  it("maps each known reason to its exact operator-facing label", () => {
    expect(classifyFailureReason("fix-produced-no-content")).toBe("fix produced no content");
    expect(classifyFailureReason("branch-ref-ahead-reset")).toBe(
      "branch-ref ahead of integration target (reset for retry)",
    );
    expect(classifyFailureReason("branch-authority-unproven")).toBe(
      "branch authority unproven (no reset for retry)",
    );
  });

  it("describes unproven authority without phantom branding", () => {
    const label = classifyFailureReason("branch-authority-unproven");
    expect(label).toContain("unproven");
    expect(label.toLowerCase()).not.toContain("phantom");
  });

  it("keeps the three known labels pairwise distinct", () => {
    const labels = [
      classifyFailureReason("fix-produced-no-content"),
      classifyFailureReason("branch-ref-ahead-reset"),
      classifyFailureReason("branch-authority-unproven"),
    ];
    expect(new Set(labels).size).toBe(3);
  });

  it("preserves the catch-all semantics for unknown reasons", () => {
    const unprovenLabel = "branch authority unproven (no reset for retry)";
    expect(classifyFailureReason("authority-probe-failed")).toBe(unprovenLabel);
    expect(classifyFailureReason("future-reason")).toBe(unprovenLabel);
  });
});
