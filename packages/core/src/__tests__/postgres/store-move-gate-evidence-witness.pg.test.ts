/**
 * FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908, Step 1):
 * PG regression for the destruction witness at the move seam: when the reopen hooks DESTROY a
 * card's `workflowStepResults`, the committed row carries a structural witness of that destruction
 * in the same transaction - for user exits AND engine-sourced reopens (RUFU-225's shape: never
 * approval-held, witnessed by nothing before this card) - and for NO carve-out move
 * (`workflow-graph`, `workflow-remediation`, `plan-approval`). The witness is a reporting key,
 * never a decision key: this suite asserts nothing about merge refusals changing.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import * as schema from "../../postgres/schema/index.js";
import {
  GATE_EVIDENCE_WITNESS_METADATA_KEY,
  readGateEvidenceWitness,
} from "../../workflows/gate-evidence-witness.js";
import type { GateEvidenceWitness } from "../../workflows/gate-evidence-witness.js";
import {
  getTaskMergeBlocker,
  isPreMergeStepsNotRunBlocker,
  isPreMergeStepsNotRunRefusal,
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
} from "../../merge/task-merge.js";
import { evaluatePreMergeApprovals, findGateEvidenceWipedRequiredStepIds } from "../../merge/pre-merge-approval.js";
import { resolveRequiredPreMergeStepIds } from "../../merge/required-pre-merge-steps.js";
import { BUILTIN_CODING_WORKFLOW_IR } from "../../workflows/builtin-coding-workflow-ir.js";
import { deriveTaskStallReason, gateEvidenceWipedStallReason } from "../../tasks/task-stall-reason.js";

const pgTest = pgDescribe;

const HOLD_EVENT = "task:move-cleared-approval-hold";

/** Approved rows the wipe destroys: both gates completed before the move. */
const approvedRows = [
  {
    workflowStepId: "plan-review",
    workflowStepName: "Plan Review",
    phase: "pre-merge" as const,
    status: "passed" as const,
    verdict: "APPROVE" as const,
    startedAt: "2026-09-16T00:00:00.000Z",
    completedAt: "2026-09-16T14:22:53.000Z",
  },
  {
    workflowStepId: "code-review",
    workflowStepName: "Code Review",
    phase: "pre-merge" as const,
    status: "passed" as const,
    verdict: "APPROVE_WITH_NOTES" as const,
    startedAt: "2026-09-17T00:00:00.000Z",
    completedAt: "2026-09-17T13:20:31.000Z",
  },
];

pgTest("gate evidence destruction witness at the move seam (PostgreSQL, RUFU-908)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_gate_evidence_witness",
    projectId: "rufu908-witness",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  /** Seed an in-review card carrying completed pre-merge rows and no approval hold. */
  async function seedReviewCard(
    id: string,
    opts: { rows?: readonly Record<string, unknown>[]; sourceMetadata?: Record<string, unknown> } = {},
  ) {
    const store = h.store();
    await store.createTaskWithReservedId(
      { description: id, column: "in-review" },
      { taskId: id, applyDefaultWorkflowSteps: false },
    );
    await store.updateTask(id, {
      enabledWorkflowSteps: ["plan-review", "code-review"],
      workflowStepResults: (opts.rows ?? approvedRows) as never,
      ...(opts.sourceMetadata ? { sourceMetadataPatch: opts.sourceMetadata } : {}),
    });
    store.taskCache.delete(id);
  }

  it("writes the witness on a legal user review-to-WIP exit, on the committed row", async () => {
    const store = h.store();
    await seedReviewCard("rufu908-w1");
    await store.moveTask("rufu908-w1", "in-progress", { moveSource: "user" });
    const moved = await store.getTask("rufu908-w1");
    expect(moved?.workflowStepResults ?? undefined).toBeUndefined();
    const witness = readGateEvidenceWitness(moved!);
    expect(witness).toBeDefined();
    expect(witness!.movedFrom).toBe("in-review");
    expect(witness!.movedTo).toBe("in-progress");
    expect(witness!.moveSource).toBe("user");
    expect(typeof witness!.wipedAt).toBe("string");
    expect(witness!.priorSatisfied.map((entry) => entry.gateId).sort()).toEqual(["code-review", "plan-review"]);
    expect(witness!.priorSatisfied.find((entry) => entry.gateId === "plan-review")).toMatchObject({
      status: "passed",
      verdict: "APPROVE",
      completedAt: "2026-09-16T14:22:53.000Z",
    });
  });

  it("writes the witness on a legal user review-to-planning exit", async () => {
    const store = h.store();
    await seedReviewCard("rufu908-w2");
    await store.moveTask("rufu908-w2", "todo", { moveSource: "user" });
    const moved = await store.getTask("rufu908-w2");
    expect(moved?.workflowStepResults ?? undefined).toBeUndefined();
    const witness = readGateEvidenceWitness(moved!);
    expect(witness).toMatchObject({ movedFrom: "in-review", movedTo: "todo", moveSource: "user" });
    expect(witness!.priorSatisfied).toHaveLength(2);
  });

  it("writes the witness for an engine-sourced reopen with no approval hold (RUFU-225's shape)", async () => {
    const store = h.store();
    await seedReviewCard("rufu908-w3");
    // No status, no hold, no pause: `isTaskBlockedOnApproval` is false, so the approval-hold
    // branch never sees this card - and the ungated witness does.
    await store.moveTask("rufu908-w3", "in-progress", { moveSource: "engine", lifecycleReason: "code-review-revise-remediation", bypassGuards: true });
    const moved = await store.getTask("rufu908-w3");
    expect(moved?.workflowStepResults ?? undefined).toBeUndefined();
    const witness = readGateEvidenceWitness(moved!);
    expect(witness).toMatchObject({ movedFrom: "in-review", movedTo: "in-progress", moveSource: "engine" });
    expect(witness!.priorSatisfied).toHaveLength(2);
  });

  it("is NOT written for the workflow-graph review-to-WIP carve-out", async () => {
    const store = h.store();
    await seedReviewCard("rufu908-w4");
    await store.moveTask("rufu908-w4", "in-progress", { moveSource: "engine", workflowMoveSource: "workflow-graph", lifecycleReason: "code-review-revise-remediation", bypassGuards: true });
    const moved = await store.getTask("rufu908-w4");
    // The carve-out preserves the rows, so the observed wipe never fired: no witness.
    expect(moved?.workflowStepResults?.length).toBe(2);
    expect(moved?.sourceMetadata?.[GATE_EVIDENCE_WITNESS_METADATA_KEY]).toBeUndefined();
  });

  it("is NOT written for the workflow-remediation carve-out", async () => {
    const store = h.store();
    await seedReviewCard("rufu908-w5");
    await store.moveTask("rufu908-w5", "in-progress", { moveSource: "engine", workflowMoveSource: "workflow-remediation", lifecycleReason: "code-review-revise-remediation", bypassGuards: true });
    const moved = await store.getTask("rufu908-w5");
    expect(moved?.workflowStepResults?.length).toBe(2);
    expect(moved?.sourceMetadata?.[GATE_EVIDENCE_WITNESS_METADATA_KEY]).toBeUndefined();
  });

  it("is NOT written for the plan-approval carve-out", async () => {
    const store = h.store();
    await seedReviewCard("rufu908-w6");
    await store.moveTask("rufu908-w6", "in-progress", { moveSource: "user", workflowMoveSource: "plan-approval", preserveStatus: true });
    const moved = await store.getTask("rufu908-w6");
    expect(moved?.workflowStepResults?.length).toBe(2);
    expect(moved?.sourceMetadata?.[GATE_EVIDENCE_WITNESS_METADATA_KEY]).toBeUndefined();
  });

  it("a second wipe does not clobber the first witness", async () => {
    const store = h.store();
    await seedReviewCard("rufu908-w7");
    await store.moveTask("rufu908-w7", "in-progress", { moveSource: "user" });
    const first = readGateEvidenceWitness(await store.getTask("rufu908-w7"))!;
    expect(first.movedTo).toBe("in-progress");

    // Re-run the gates in WIP, then exit again: the second destruction is real, the first record stays.
    await store.updateTask("rufu908-w7", { workflowStepResults: approvedRows as never });
    store.taskCache.delete("rufu908-w7");
    await store.moveTask("rufu908-w7", "todo", { moveSource: "user" });
    const second = readGateEvidenceWitness(await store.getTask("rufu908-w7"))!;
    expect(second).toEqual(first);
  });

  it("a pending-only row yields an empty priorSatisfied on the committed witness", async () => {
    const store = h.store();
    await seedReviewCard("rufu908-w8", {
      rows: [{
        workflowStepId: "plan-review",
        workflowStepName: "Plan Review",
        phase: "pre-merge",
        status: "pending",
        startedAt: "2026-09-16T00:00:00.000Z",
      }],
    });
    await store.moveTask("rufu908-w8", "in-progress", { moveSource: "user" });
    const witness = readGateEvidenceWitness(await store.getTask("rufu908-w8"))!;
    expect(witness.priorSatisfied).toEqual([]);
  });

  it("unrelated sourceMetadata keys survive the witness write", async () => {
    const store = h.store();
    await seedReviewCard("rufu908-w9", { sourceMetadata: { duplicateOf: ["RUFU-1"], handoffFrom: "RUFU-2" } });
    await store.moveTask("rufu908-w9", "in-progress", { moveSource: "user" });
    const moved = await store.getTask("rufu908-w9");
    expect(moved?.sourceMetadata?.duplicateOf).toEqual(["RUFU-1"]);
    expect(moved?.sourceMetadata?.handoffFrom).toBe("RUFU-2");
    expect(readGateEvidenceWitness(moved!)).toBeDefined();
  });

  it("a malformed committed payload reads as no witness, never as a claim", async () => {
    const store = h.store();
    await seedReviewCard("rufu908-w10", {
      sourceMetadata: { [GATE_EVIDENCE_WITNESS_METADATA_KEY]: { wipedAt: 42, priorSatisfied: "nope" } },
    });
    const before = await store.getTask("rufu908-w10");
    expect(readGateEvidenceWitness(before!)).toBeUndefined();
    // And the witness write still lands beside it (the malformed value is replaced, not kept).
    await store.moveTask("rufu908-w10", "in-progress", { moveSource: "user" });
    const moved = await store.getTask("rufu908-w10");
    const witness = readGateEvidenceWitness(moved!);
    expect(witness).toBeDefined();
    expect((witness as GateEvidenceWitness).moveSource).toBe("user");
  });
});

/*
FNXC:GateEvidenceWitness 2026-12-11-07:20 (RUFU-908, Step 6): the cross-cutting symptom suite.
One store-resident cycle through the REAL move seam answers the card's whole question end to end:
a legal user exit from review destroys the rows and commits the witness; the card comes back to
review; the door refuses with the byte-identical canonical sentence; the finder and the stall reason
separate the evidence-wiped class from the never-ran class; and the RUFU-297 audit behavior is
unchanged per hold class. Mirrors defect C in store-move-approval-hold-clear.pg.test.ts: the door is
asked with the gate set `resolveRequiredPreMergeStepIds` itself produces, so the fixture and the
production question cannot drift.
*/
pgTest("RUFU-908 cross-cutting symptom cycle: wipe, refusal, class, and audit rows (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_gate_evidence_cycle",
    projectId: "rufu908-cycle",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  /*
  The cycle suite's approved rows: identical to the Step 1 fixture EXCEPT the code-review row carries
  a `reviewInputFingerprint`, because `resolveUnprovenReviewApproval` (FN-279 / RUFU-565) downgrades a
  content-review approval WITHOUT one to `failed`, and the cycle's pre-wipe assertion needs both gates
  provably approved at the door before the wipe destroys them.
  */
  const cycleRows = [
    {
      workflowStepId: "plan-review",
      workflowStepName: "Plan Review",
      phase: "pre-merge" as const,
      status: "passed" as const,
      verdict: "APPROVE" as const,
      startedAt: "2026-09-16T00:00:00.000Z",
      completedAt: "2026-09-16T14:22:53.000Z",
    },
    {
      workflowStepId: "code-review",
      workflowStepName: "Code Review",
      phase: "pre-merge" as const,
      status: "passed" as const,
      verdict: "APPROVE_WITH_NOTES" as const,
      reviewInputFingerprint: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      startedAt: "2026-09-17T00:00:00.000Z",
      completedAt: "2026-09-17T13:20:31.000Z",
    },
  ];

  async function seedCard(id: string, over: { rows?: readonly Record<string, unknown>[]; status?: string; awaitingApprovalReason?: string } = {}) {
    const store = h.store();
    await store.createTaskWithReservedId(
      { description: id, column: "in-review" },
      { taskId: id, applyDefaultWorkflowSteps: false },
    );
    await store.updateTask(id, {
      enabledWorkflowSteps: ["plan-review", "code-review"],
      ...(over.rows !== undefined ? { workflowStepResults: over.rows as never } : {}),
      ...(over.status ? { status: over.status as never, awaitingApprovalReason: over.awaitingApprovalReason as never } : {}),
    });
    store.taskCache.delete(id);
  }

  /** Mark the card's steps done - the door's earlier arm answers "task has incomplete steps" otherwise. */
  async function markStepsDone(id: string) {
    const store = h.store();
    const live = await store.getTask(id);
    await store.updateTask(id, { steps: (live?.steps ?? []).map((s) => ({ ...s, status: "done" as const })) });
    store.taskCache.delete(id);
  }

  /** RUFU-453's drain-before-read: an accepted audit emit is not yet a durable row. */
  async function holdAuditRows(taskId: string) {
    await h.store().flushRunAuditSink();
    return h.adminDb()
      .select({ metadata: schema.project.runAuditEvents.metadata })
      .from(schema.project.runAuditEvents)
      .where(and(eq(schema.project.runAuditEvents.taskId, taskId), eq(schema.project.runAuditEvents.mutationType, HOLD_EVENT)));
  }

  it("the full cycle: user exit wipes and witnesses, the door refuses byte-identically, the finder and stall reason separate the classes", async () => {
    const store = h.store();
    await seedCard("rufu908-c1", { rows: cycleRows });

    // The demanded gate set comes from the SAME resolver the merge doors use.
    const seeded = await store.getTask("rufu908-c1");
    const required = resolveRequiredPreMergeStepIds(BUILTIN_CODING_WORKFLOW_IR, seeded?.enabledWorkflowSteps, seeded ?? undefined);
    expect([...required].sort()).toEqual(["code-review", "plan-review"]);
    // The pre-wipe card is provably approved at the door: it is not the defect.
    expect(evaluatePreMergeApprovals(seeded!, { requiredPreMergeStepIds: required }).every((r) => r.state === "approved")).toBe(true);

    // A real user move out of the review lane - the wipe, not a simulated patch.
    await store.moveTask("rufu908-c1", "in-progress", { moveSource: "user" });
    const reopened = await store.getTask("rufu908-c1");
    expect(reopened?.workflowStepResults ?? undefined).toBeUndefined();
    expect(readGateEvidenceWitness(reopened!)).toMatchObject({ movedFrom: "in-review", movedTo: "in-progress", moveSource: "user" });

    // Model the rest of the real lifecycle (defect C's shape): the card executes and hands itself
    // back to the review lane. Steps done, so no earlier door arm stands in for the one under test.
    await store.updateTask("rufu908-c1", {
      steps: (reopened!.steps ?? []).map((s) => ({ ...s, status: "done" as const })),
    });
    store.taskCache.delete("rufu908-c1");
    await store.moveTask("rufu908-c1", "in-review", { moveSource: "engine" });

    const atDoor = await store.getTask("rufu908-c1");
    expect(atDoor?.column).toBe("in-review");
    expect(atDoor?.workflowStepResults ?? undefined).toBeUndefined();

    // (1) The door's refusal is BYTE-IDENTICAL to the pre-wipe sentence: D3 holds at the store seam.
    const blocker = getTaskMergeBlocker(atDoor!, { requiredPreMergeStepIds: required });
    expect(blocker).toBe(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
    expect(isPreMergeStepsNotRunBlocker(blocker)).toBe(true);

    // (2) The finder separates the classes on the committed rows: both gates are the wiped class.
    expect(findGateEvidenceWipedRequiredStepIds(atDoor!, { requiredPreMergeStepIds: required }).sort())
      .toEqual(["code-review", "plan-review"]);
    expect(
      evaluatePreMergeApprovals(atDoor!, { requiredPreMergeStepIds: required })
        .map((r) => `${r.workflowStepId}:${r.state}:wiped=${r.gateEvidenceWiped === true}`)
        .sort(),
    ).toEqual(["code-review:missing:wiped=true", "plan-review:missing:wiped=true"]);

    // (3) The operator-facing stall reason keeps the fixed code and carries the class sentence with
    // the canonical blocker as its suffix (the wrap-aware classifier keeps answering).
    const stall = await deriveTaskStallReason(atDoor!, { requiredPreMergeStepIds: required });
    expect(stall?.code).toBe("pre-merge-gate-pending");
    expect(stall?.reason).toContain("evidence-wiped");
    expect(stall?.reason?.endsWith(PRE_MERGE_STEPS_NOT_RUN_BLOCKER)).toBe(true);
    // The wrap-aware classifier (the predicate the stall arm itself consults) still answers; the
    // strict-equality one is for exact sentences only and is asserted on the door blocker above.
    expect(isPreMergeStepsNotRunRefusal(stall?.reason)).toBe(true);
  });

  it("audit rows per class: a held wipe keeps its RUFU-297 row AND gains the witness; an unheld wipe records none", async () => {
    const store = h.store();
    // Held shape: the approval-hold clear fires (RUFU-297) and the witness lands beside it. The card
    // MUST carry non-empty rows - `plan-review-replan-cap` clears the status only when the wipe
    // actually fired (`wipedDuringMove`), and an empty row set is not a wipe.
    await seedCard("rufu908-c2", { rows: cycleRows, status: "awaiting-approval", awaitingApprovalReason: "plan-review-replan-cap" });
    await store.moveTask("rufu908-c2", "in-progress", { moveSource: "user" });
    expect((await holdAuditRows("rufu908-c2")).length).toBe(1);
    expect(readGateEvidenceWitness(await store.getTask("rufu908-c2"))).toBeDefined();

    // Unheld shape (RUFU-225): no hold event is fabricated, and the witness is the only new record.
    await seedCard("rufu908-c3", { rows: cycleRows });
    await store.moveTask("rufu908-c3", "in-progress", { moveSource: "user" });
    expect((await holdAuditRows("rufu908-c3")).length).toBe(0);
    expect(readGateEvidenceWitness(await store.getTask("rufu908-c3"))).toBeDefined();
  });

  it("counter-arm: a genuine never-ran card keeps the byte-identical refusal, the never-ran class, and the canonical stall sentence", async () => {
    const store = h.store();
    await seedCard("rufu908-c4", { rows: [] });
    await markStepsDone("rufu908-c4");
    const atDoor = await store.getTask("rufu908-c4");
    const required = resolveRequiredPreMergeStepIds(BUILTIN_CODING_WORKFLOW_IR, atDoor?.enabledWorkflowSteps, atDoor ?? undefined);

    expect(getTaskMergeBlocker(atDoor!, { requiredPreMergeStepIds: required })).toBe(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
    expect(findGateEvidenceWipedRequiredStepIds(atDoor!, { requiredPreMergeStepIds: required })).toEqual([]);
    expect(evaluatePreMergeApprovals(atDoor!, { requiredPreMergeStepIds: required }).some((r) => r.gateEvidenceWiped === true)).toBe(false);

    // The never-ran stall reason is the canonical sentence itself - byte-identical to today.
    const stall = await deriveTaskStallReason(atDoor!, { requiredPreMergeStepIds: required });
    expect(stall?.code).toBe("pre-merge-gate-pending");
    expect(stall?.reason).toBe(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
    expect(stall?.reason).not.toContain("evidence-wiped");
  });

  it("counter-arm: a card that re-ran a gate after the wipe is claimed by its fresh row, never the stale witness", async () => {
    const store = h.store();
    await seedCard("rufu908-c5", { rows: cycleRows });
    await store.moveTask("rufu908-c5", "in-progress", { moveSource: "user" });
    // The witness survives, but a legitimate re-run recreates the rows: read-time supersede, never a repair.
    await store.updateTask("rufu908-c5", { workflowStepResults: cycleRows as never });
    store.taskCache.delete("rufu908-c5");
    const atDoor = await store.getTask("rufu908-c5");
    const required = resolveRequiredPreMergeStepIds(BUILTIN_CODING_WORKFLOW_IR, atDoor?.enabledWorkflowSteps, atDoor ?? undefined);

    expect(findGateEvidenceWipedRequiredStepIds(atDoor!, { requiredPreMergeStepIds: required })).toEqual([]);
    expect(getTaskMergeBlocker(atDoor!, { requiredPreMergeStepIds: required })).not.toBe(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
  });
});