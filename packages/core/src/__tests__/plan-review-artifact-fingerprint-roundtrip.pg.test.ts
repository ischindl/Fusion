/*
 * STAS-400: the Plan Review charge guard reads `planReviewArtifactFingerprint` back off a
 * persisted row in a LATER round, so a mock that echoes whatever it was handed proves nothing
 * about the only property the guard depends on: that the value survives the store.
 *
 * This file is therefore a real-store round-trip, not a serialization unit test. It writes a
 * plan-review row through `TaskStore.updateTask` on PostgreSQL and reads it back with
 * `getTask`, because the guard's input is exactly that read. If the durable layer ever drops
 * an unknown step-result key, the guard silently stops firing and the unchanged-artifact
 * replan loop returns - and every engine-side unit test would stay green while that happened,
 * because each of them supplies its own row object.
 *
 * The second assertion pins the OTHER direction of the same hazard: `toSnapshot` is what puts
 * a round into `priorAttempts`, and the seam's predecessor is `priorAttempts[0]`. A snapshot
 * that lost the identity would make every comparison "identity unknown", which the predicate
 * deliberately charges rather than treats as unchanged - so the failure mode here is not a
 * crash, it is the ceiling quietly climbing again.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import type { WorkflowStepResult } from "../types.js";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../__test-utils__/pg-test-harness.js";
import { archiveTerminalWorkflowStepFailures, toSnapshot } from "../workflows/workflow-step-results.js";

const ARTIFACT_IDENTITY = "sha256:6f2c1d0a9b7e4c53a1f8d6e0b3c7a95d4e2f18c6b0a3d57e9f1c2b4d6a8e0f3c";
const PREDECESSOR_IDENTITY = "sha256:11aa22bb33cc44dd55ee66ff77aa88bb99cc00dd11ee22ff33aa44bb55cc66dd";

function planReviewRow(overrides: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: "plan-review",
    workflowStepName: "Plan Review",
    phase: "pre-merge",
    source: "optional-group",
    status: "failed",
    verdict: "REVISE",
    startedAt: "2026-11-10T07:00:00.000Z",
    completedAt: "2026-11-10T07:04:00.000Z",
    planReviewAttemptCount: 3,
    planReviewArtifactFingerprint: ARTIFACT_IDENTITY,
    ...overrides,
  };
}

pgDescribe("planReviewArtifactFingerprint durability (STAS-400)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_stas400_fp",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  it("survives a real TaskStore write and read, which is what a later round compares against", async () => {
    const store = h.store();
    await store.createTaskWithReservedId(
      { description: "STAS-400 round-trip card", column: "todo" },
      { taskId: "STAS-400RT", applyDefaultWorkflowSteps: false },
    );
    await store.updateTask("STAS-400RT", { workflowStepResults: [planReviewRow()] });

    const reread = await store.getTask("STAS-400RT");
    const row = reread?.workflowStepResults?.[0];
    expect(row?.planReviewArtifactFingerprint).toBe(ARTIFACT_IDENTITY);
    // The neighbour fields the guard also reads must survive the same trip unchanged.
    expect(row?.planReviewAttemptCount).toBe(3);
    expect(row?.verdict).toBe("REVISE");
  });

  it("enters priorAttempts through toSnapshot, the read the remediation seam compares", async () => {
    const archived = archiveTerminalWorkflowStepFailures([planReviewRow()], "2026-11-10T08:00:00.000Z", {
      workflowStepIds: new Set(["plan-review"]),
    });
    const carrier = archived?.[0];
    expect(carrier?.priorAttempts?.[0]?.planReviewArtifactFingerprint).toBe(ARTIFACT_IDENTITY);

    // The seam reads the newest retained snapshot; prove the identity is what a comparison sees.
    expect(toSnapshot(planReviewRow({ priorAttempts: [planReviewRow()] })).planReviewArtifactFingerprint)
      .toBe(ARTIFACT_IDENTITY);
  });

  it("keeps the predecessor identity inside a retained snapshot across the same store round-trip", async () => {
    const store = h.store();
    await store.createTaskWithReservedId(
      { description: "STAS-400 history card", column: "todo" },
      { taskId: "STAS-400RT2", applyDefaultWorkflowSteps: false },
    );
    const withHistory = planReviewRow({
      planReviewArtifactFingerprint: ARTIFACT_IDENTITY,
      priorAttempts: [planReviewRow({ planReviewArtifactFingerprint: PREDECESSOR_IDENTITY, priorAttempts: undefined })],
    });
    await store.updateTask("STAS-400RT2", { workflowStepResults: [withHistory] });

    const row = (await store.getTask("STAS-400RT2"))?.workflowStepResults?.[0];
    expect(row?.planReviewArtifactFingerprint).toBe(ARTIFACT_IDENTITY);
    expect(row?.priorAttempts?.[0]?.planReviewArtifactFingerprint).toBe(PREDECESSOR_IDENTITY);
  });

  it("absents rather than fabricates an identity on a row written without one", async () => {
    const store = h.store();
    await store.createTaskWithReservedId(
      { description: "STAS-400 pre-fix row", column: "todo" },
      { taskId: "STAS-400RT3", applyDefaultWorkflowSteps: false },
    );
    const legacy = planReviewRow();
    delete legacy.planReviewArtifactFingerprint;
    await store.updateTask("STAS-400RT3", { workflowStepResults: [legacy] });

    const row = (await store.getTask("STAS-400RT3"))?.workflowStepResults?.[0];
    expect(row?.planReviewArtifactFingerprint).toBeUndefined();
  });
});
