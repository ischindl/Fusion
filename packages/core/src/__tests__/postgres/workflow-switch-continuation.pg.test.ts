/*
FNXC:WorkflowSwitchContinuation 2026-12-16-11:42:
Symptom verification for RUFU-1068, captured as an assertion instead of a log-reading.

Measured defect: a card whose durable `kind:"task"` continuation parked on a node the
TARGET workflow does not declare (e.g. `plan-review` against the WF-004 hotfix shape)
was switched to that workflow and sat non-dispatchable for 48 minutes with ZERO
evidence anywhere — no `sourceMetadata.wipAdmissionStall`, no `task:workflow-run-suspended`,
no `overlapBlockedBy` edge. Both switch seams reconciled the COLUMN only
(`resolveSwitchReconciliation`) and preserved resume state (`preserveResumeState: true`
in `rehomeOccupantImpl`), while every downstream placement consumer ignores a
continuation that names a node the IR does not declare (`execute-workflow-graph.ts`
drops it, debug-log only).

This file asserts the durable state on BOTH public seams:
  1. no ACTIVE `kind:"task"` row for the card names a node the target IR omits;
  2. the retired row is `cancelled` with `lastError: "superseded-by-workflow-switch"`
     and `leaseOwner: null`;
  3. exactly one `task:workflow-switch-continuation` run-audit row for the card with
     the undeclared node id named in its metadata;
  4. the card's own history carries one sentence naming the switch and the retired node.

The pre-change baseline for assertions 1-4 is RED by construction: the continuation
row stays ACTIVE at `plan-review` and the evidence pair is empty — that empty pair IS
the 48-minute silence.

Production shape: driven through PUBLIC store seams with the `workflowColumns` flag
never written, on the shared pg harness, exactly like
`workflow-reconciliation-production-shape.pg.test.ts`.

FOREACH ARITY NOTE: `idx_workflow_work_items_one_active_task_continuation` admits at
most ONE active `kind:"task"` row per task (proved by `workflow-continuation-slot.pg.test.ts`),
so a two-active-siblings shape is not reachable at the store level; the mixed
declared/undeclared sibling case is covered by the pure policy unit test in
`__tests__/workflow-switch-continuation.test.ts`.
*/
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { BUILTIN_CODING_WORKFLOW_IR } from "../../workflows/builtin-coding-workflow-ir.js";
import { parseWorkflowIr } from "../../workflows/workflow-ir.js";
import { ACTIVE_WORKFLOW_WORK_ITEM_STATES } from "../../types.js";
import type { Task, WorkflowIrV2, WorkflowWorkItem } from "../../types.js";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";

const SWITCH_CONTINUATION_MUTATION = "task:workflow-switch-continuation";

/** The WF-004 shape: the built-in coding graph with the `plan-review` (and its
 *  no-op side gate) removed and the seam rewired planning -> execute. The target
 *  therefore declares NO `plan-review` node. */
function fastLaneIrWithoutPlanReview(name: string): WorkflowIrV2 {
  const ir = structuredClone(BUILTIN_CODING_WORKFLOW_IR) as WorkflowIrV2;
  ir.name = name;
  const removed = new Set(["plan-review", "plan-review-no-op", "plan-replan"]);
  ir.nodes = ir.nodes.filter((node) => !removed.has(node.id));
  ir.edges = ir.edges.filter((edge) => !removed.has(edge.from) && !removed.has(edge.to));
  ir.edges.push({ from: "planning", to: "execute", condition: "success" });
  // The premise must be proven, not assumed: the clone really parses and really
  // omits the node the measured card was parked on.
  const parsed = parseWorkflowIr(ir);
  expect(parsed.nodes.some((node) => node.id === "plan-review")).toBe(false);
  return ir;
}

/** A same-node-id target: the built-in coding graph under a different name. A
 *  switch to this must retire NOTHING (the node set is shared). */
function sameNodeIr(name: string): WorkflowIrV2 {
  const ir = structuredClone(BUILTIN_CODING_WORKFLOW_IR) as WorkflowIrV2;
  ir.name = name;
  return ir;
}

pgDescribe("workflow switch reconciles the continuation (RUFU-1068 symptom verification)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_switch_continuation",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  /** Install an active `kind:"task"` continuation through the sanctioned writer shape. */
  async function installContinuation(task: Task, nodeId: string): Promise<void> {
    await h.store().upsertWorkflowWorkItem({
      runId: `${task.id}:wf:${nodeId}`,
      taskId: task.id,
      nodeId,
      kind: "task",
      state: "running",
      leaseOwner: `executor:${task.id}`,
      leaseExpiresAt: null,
      nodeInstanceId: nodeId,
    });
  }

  async function activeTaskRows(taskId: string): Promise<WorkflowWorkItem[]> {
    const items = await h.store().listWorkflowWorkItemsForTask(taskId, { kinds: ["task"] });
    return items.filter((item) => ACTIVE_WORKFLOW_WORK_ITEM_STATES.includes(item.state));
  }

  async function switchContinuationAuditRows(taskId: string): Promise<unknown[]> {
    // RUFU-453: an accepted emit is not yet a durable row — drain before counting.
    await h.store().flushRunAuditSink();
    const events = await h.store().getRunAuditEventsAsync({ taskId });
    return events.filter((event) => event.mutationType === SWITCH_CONTINUATION_MUTATION);
  }

  async function historyLines(taskId: string): Promise<string[]> {
    const task = await h.store().getTask(taskId);
    return (task?.log ?? []).map((entry) => `${entry.action} ${entry.outcome ?? ""}`);
  }

  it("bare seam: a continuation parked on an undeclared node is retired with one audit row and one history line", async () => {
    const store = h.store();
    const source = await store.createWorkflowDefinition({
      name: "switch-continuation source bare",
      ir: structuredClone(BUILTIN_CODING_WORKFLOW_IR) as WorkflowIrV2,
      layout: {},
    });
    const target = await store.createWorkflowDefinition({
      name: "switch-continuation fast lane bare",
      ir: fastLaneIrWithoutPlanReview("switch-continuation fast lane bare"),
      layout: {},
    });
    const task = await store.createTask({ description: "bare seam continuation" });
    await store.selectTaskWorkflow(task.id, source.id);
    await installContinuation(task, "plan-review");

    await store.selectTaskWorkflow(task.id, target.id);

    // (1) no ACTIVE task row names a node the target IR omits
    const active = await activeTaskRows(task.id);
    expect(active.map((item) => item.nodeId)).not.toContain("plan-review");
    // (2) the retired row is cancelled truthfully, lease cleared
    const all = await store.listWorkflowWorkItemsForTask(task.id, { kinds: ["task"] });
    const retired = all.find((item) => item.nodeId === "plan-review");
    expect(retired?.state).toBe("cancelled");
    expect(retired?.lastError).toBe("superseded-by-workflow-switch");
    expect(retired?.leaseOwner).toBeNull();
    // (3) exactly one audit row, naming the undeclared node in its metadata
    const audits = await switchContinuationAuditRows(task.id);
    expect(audits).toHaveLength(1);
    const metadata = (audits[0] as { metadata?: Record<string, unknown> }).metadata;
    expect(metadata?.undeclaredNodeIds).toContain("plan-review");
    // (4) the card's history names the switch and the retired node
    const lines = await historyLines(task.id);
    expect(lines.some((line) => line.includes("plan-review"))).toBe(true);
  });

  it("reconciling seam: the same retirement happens and emits exactly ONE evidence row (idempotence)", async () => {
    const store = h.store();
    const source = await store.createWorkflowDefinition({
      name: "switch-continuation source reconcile",
      ir: structuredClone(BUILTIN_CODING_WORKFLOW_IR) as WorkflowIrV2,
      layout: {},
    });
    const target = await store.createWorkflowDefinition({
      name: "switch-continuation fast lane reconcile",
      ir: fastLaneIrWithoutPlanReview("switch-continuation fast lane reconcile"),
      layout: {},
    });
    const task = await store.createTask({ description: "reconciling seam continuation" });
    await store.selectTaskWorkflow(task.id, source.id);
    await installContinuation(task, "plan-review");

    await store.selectTaskWorkflowAndReconcile(task.id, target.id);

    const active = await activeTaskRows(task.id);
    expect(active.map((item) => item.nodeId)).not.toContain("plan-review");
    const all = await store.listWorkflowWorkItemsForTask(task.id, { kinds: ["task"] });
    const retired = all.find((item) => item.nodeId === "plan-review");
    expect(retired?.state).toBe("cancelled");
    expect(retired?.lastError).toBe("superseded-by-workflow-switch");
    expect(retired?.leaseOwner).toBeNull();
    // The reconciling seam delegates to the bare seam AND runs its own apply step;
    // the operation must be idempotent so the delegating caller never double-emits.
    const audits = await switchContinuationAuditRows(task.id);
    expect(audits).toHaveLength(1);
    const lines = await historyLines(task.id);
    expect(lines.filter((line) => line.includes("plan-review"))).toHaveLength(1);
  });

  it("gate evidence both ways: a passed plan-review row does not keep the undeclared continuation alive", async () => {
    const store = h.store();
    const source = await store.createWorkflowDefinition({
      name: "switch-continuation source gate-evidence",
      ir: structuredClone(BUILTIN_CODING_WORKFLOW_IR) as WorkflowIrV2,
      layout: {},
    });
    const target = await store.createWorkflowDefinition({
      name: "switch-continuation fast lane gate-evidence",
      ir: fastLaneIrWithoutPlanReview("switch-continuation fast lane gate-evidence"),
      layout: {},
    });
    const task = await store.createTask({ description: "gate evidence continuation" });
    await store.selectTaskWorkflow(task.id, source.id);
    await installContinuation(task, "plan-review");
    // A RELEASED gate: a passed plan-review step-result row on the card.
    await store.updateTask(task.id, {
      workflowStepResults: [{
        workflowStepId: "plan-review",
        workflowStepName: "Plan Review",
        status: "passed",
      }],
    });

    await store.selectTaskWorkflowAndReconcile(task.id, target.id);

    const active = await activeTaskRows(task.id);
    expect(active.map((item) => item.nodeId)).not.toContain("plan-review");
    const audits = await switchContinuationAuditRows(task.id);
    expect(audits).toHaveLength(1);
  });

  it("legal switch: a target declaring the node retires nothing and emits nothing", async () => {
    const store = h.store();
    const source = await store.createWorkflowDefinition({
      name: "switch-continuation source legal",
      ir: structuredClone(BUILTIN_CODING_WORKFLOW_IR) as WorkflowIrV2,
      layout: {},
    });
    const target = await store.createWorkflowDefinition({
      name: "switch-continuation same nodes legal",
      ir: sameNodeIr("switch-continuation same nodes legal"),
      layout: {},
    });
    const task = await store.createTask({ description: "legal switch continuation" });
    await store.selectTaskWorkflow(task.id, source.id);
    await installContinuation(task, "plan-review");
    const before = await historyLines(task.id);

    await store.selectTaskWorkflowAndReconcile(task.id, target.id);

    const active = await activeTaskRows(task.id);
    expect(active.map((item) => item.nodeId)).toContain("plan-review");
    const audits = await switchContinuationAuditRows(task.id);
    expect(audits).toHaveLength(0);
    const after = await historyLines(task.id);
    expect(after).toHaveLength(before.length);
  });

  it("no continuation: a card with no active task row switches with zero evidence", async () => {
    const store = h.store();
    const source = await store.createWorkflowDefinition({
      name: "switch-continuation source empty",
      ir: structuredClone(BUILTIN_CODING_WORKFLOW_IR) as WorkflowIrV2,
      layout: {},
    });
    const target = await store.createWorkflowDefinition({
      name: "switch-continuation fast lane empty",
      ir: fastLaneIrWithoutPlanReview("switch-continuation fast lane empty"),
      layout: {},
    });
    const task = await store.createTask({ description: "empty continuation switch" });
    await store.selectTaskWorkflow(task.id, source.id);
    const before = await historyLines(task.id);

    await store.selectTaskWorkflowAndReconcile(task.id, target.id);

    expect(await activeTaskRows(task.id)).toHaveLength(0);
    const audits = await switchContinuationAuditRows(task.id);
    expect(audits).toHaveLength(0);
    expect(await historyLines(task.id)).toHaveLength(before.length);
  });

  it("built-ins sharing node ids: switching builtin:coding to builtin:quick-fix retires a declared node nothing", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "builtin to builtin continuation" });
    await store.selectTaskWorkflow(task.id, "builtin:coding");
    // `execute` is declared by BOTH built-ins, so this switch must be a pure no-op.
    await installContinuation(task, "execute");

    await store.selectTaskWorkflowAndReconcile(task.id, "builtin:quick-fix");

    const active = await activeTaskRows(task.id);
    expect(active.map((item) => item.nodeId)).toContain("execute");
    const audits = await switchContinuationAuditRows(task.id);
    expect(audits).toHaveLength(0);
  });

  it("wide target (WF-003 shape): a node the wide IR declares survives a fast-lane-to-wide switch", async () => {
    const store = h.store();
    // Source: the fast-lane shape (no plan-review). Target: the full built-in coding
    // graph (the 11-column / extra-node WF-003 analogue), which DOES declare it.
    const source = await store.createWorkflowDefinition({
      name: "switch-continuation source wide",
      ir: fastLaneIrWithoutPlanReview("switch-continuation source wide"),
      layout: {},
    });
    const target = await store.createWorkflowDefinition({
      name: "switch-continuation wide target",
      ir: sameNodeIr("switch-continuation wide target"),
      layout: {},
    });
    const task = await store.createTask({ description: "wide target continuation" });
    await store.selectTaskWorkflow(task.id, source.id);
    // The row parks on a node only the WIDE target declares; membership is decided by
    // the TARGET IR alone, so the row must survive the switch into the wide graph.
    await installContinuation(task, "plan-review");

    const result = await store.selectTaskWorkflowAndReconcile(task.id, target.id);

    // The seam's return shape is the contract the dashboard route copies verbatim:
    // it must not grow a field. The route reads exactly these two keys.
    expect(
      Object.keys(result).every((key) => ["enabledWorkflowSteps", "reconciliation"].includes(key)),
    ).toBe(true);
    expect(result.enabledWorkflowSteps).toBeDefined();
    const active = await activeTaskRows(task.id);
    expect(active.map((item) => item.nodeId)).toContain("plan-review");
    const audits = await switchContinuationAuditRows(task.id);
    expect(audits).toHaveLength(0);
  });

  it("stale pin: workflowIrPin naming an undeclared node is cleared with the retirement", async () => {
    const store = h.store();
    const source = await store.createWorkflowDefinition({
      name: "switch-continuation source pin",
      ir: structuredClone(BUILTIN_CODING_WORKFLOW_IR) as WorkflowIrV2,
      layout: {},
    });
    const target = await store.createWorkflowDefinition({
      name: "switch-continuation fast lane pin",
      ir: fastLaneIrWithoutPlanReview("switch-continuation fast lane pin"),
      layout: {},
    });
    const task = await store.createTask({ description: "stale pin continuation" });
    await store.selectTaskWorkflow(task.id, source.id);
    await installContinuation(task, "plan-review");
    await store.updateTask(task.id, {
      workflowIrPin: "plan-review",
      workflowIrPinNodeId: "plan-review",
      workflowIrPinColumnId: "todo",
    });

    await store.selectTaskWorkflow(task.id, target.id);

    const after = await store.getTask(task.id);
    expect(after?.workflowIrPin).toBeUndefined();
    expect(after?.workflowIrPinNodeId).toBeUndefined();
    expect(after?.workflowIrPinColumnId).toBeUndefined();
    const audits = await switchContinuationAuditRows(task.id);
    expect(audits).toHaveLength(1);
  });
});