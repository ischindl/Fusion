/**
 * FNXC:WorkflowSwitchContinuation 2026-12-16-11:42:
 * RUFU-1068: a workflow switch may not leave a card standing on a node the target
 * graph does not declare, and a switch that CHANGES something must remain a
 * queryable class, never a silent state.
 *
 * Measured defect (RunFusion batch 2026-11-16, card RUFU-1061): a card whose
 * durable `kind:"task"` continuation parked on node `plan-review` was switched to
 * WF-004 (whose IR declares no `plan-review`), and sat 48 minutes in that lane
 * non-dispatchable with ZERO evidence anywhere — no `sourceMetadata.wipAdmissionStall`,
 * no `task:workflow-run-suspended`, no `overlapBlockedBy` edge. Both switch seams
 * reconciled the column only, while every downstream placement consumer drops a
 * continuation that names a node the IR does not declare (debug-log only).
 *
 * This module is the APPLY step both switch seams call:
 *   - the target IR's top-level node set decides KEEP vs RETIRE (the pure policy in
 *     workflow-reconciliation.ts);
 *   - undeclared rows are retired through the sanctioned retire primitive
 *     (`cancelActiveWorkflowWorkItemsForTask` with `excludeIds` = the declared-node
 *     siblings, so a foreach-era multi-row card loses only what the target omits);
 *   - a stale `workflowIrPin`/`workflowIrPinNodeId` naming an undeclared node is
 *     cleared in the same step (the engine's mismatch classifier is deliberately
 *     silent about it);
 *   - exactly one `task:workflow-switch-continuation` audit row plus one History
 *     sentence are written, and ONLY when a retirement actually landed.
 *
 * NOT a second placement authority: the row is RETIRED, never repointed. Placement
 * belongs to `resolveResumePlacement` (engine); core must not grow a node choice
 * that could replay a gate the card already completed. `replaceActiveTaskWorkflowContinuation`
 * is deliberately NOT used here — it retires every active task row that does not
 * match its successor key (collapsing siblings) and needs a runId derived for a
 * workflow the run never entered.
 *
 * NO stall code and NO dashboard chip: `deriveWipAdmissionStall` returns undefined
 * for any non-empty task status, so a badge would be unreachable for precisely this
 * population while dragging seven i18n catalogues and their parity tests along.
 * The evidence is the audit row + the card History line; do not "finish" this by
 * adding a stall code.
 *
 * Ordering contract: callers invoke this AFTER `store.withTaskLock(...)` has
 * returned (bare seam) or AFTER the column re-home (reconciling seam).
 * `withTaskWorkflowSerialization` must be the first lock in a transaction and
 * callers never hold two task locks; `moves.ts` already cancels active continuations
 * after a committed move, so this ordering is precedent, not invention. The
 * operation is IDEMPOTENT: zero retirements means zero writes, zero audit rows,
 * zero History lines, so the reconciling seam (which delegates to the bare seam
 * first) never double-emits.
 */
import { TaskStore } from "../store.js";
import { parseWorkflowIr } from "../workflows/workflow-ir.js";
import {
  resolveSwitchContinuationReconciliation,
  resolveSwitchReconciliation,
  type SwitchContinuationRow,
} from "../workflows/workflow-reconciliation.js";
import type { WorkflowIr } from "../workflows/workflow-ir-types.js";
import { emitBoundedRunAuditWithOutcome } from "../run-audit/emit-bounded-run-audit.js";
import { createLogger } from "../process/logger.js";

const switchContinuationLog = createLogger("workflow-switch-continuation");

/** The durable retirement token written on every row this apply step cancels. */
export const SWITCH_CONTINUATION_RETIRED_LAST_ERROR = "superseded-by-workflow-switch";

/** Which switch seam triggered the apply step (metadata `source`, closed set). */
export type WorkflowSwitchContinuationSource = "select" | "select-and-reconcile";

/** What one apply-step call actually did. Zero retirements = the no-op shape. */
export interface SwitchContinuationApplyResult {
  retiredCount: number;
  keptCount: number;
  /** Distinct undeclared node ids (capped at 8 for the audit metadata). */
  undeclaredNodeIds: string[];
  pinCleared: boolean;
  source: WorkflowSwitchContinuationSource;
}

const UNDECLARED_NODE_IDS_METADATA_CAP = 8;

function noOpResult(source: WorkflowSwitchContinuationSource): SwitchContinuationApplyResult {
  return { retiredCount: 0, keptCount: 0, undeclaredNodeIds: [], pinCleared: false, source };
}

/**
 * Reconcile a task's active `kind:"task"` continuations against the target
 * workflow's IR after a switch committed. Fail-safe by contract: an unreadable or
 * deleted card, an unresolvable IR, or a store without the continuation methods
 * returns "nothing reconciled" and never throws out of a switch that already
 * committed its selection.
 */
export async function reconcileTaskContinuationAfterWorkflowSwitchImpl(
  store: TaskStore,
  taskId: string,
  workflowId: string,
  source: WorkflowSwitchContinuationSource,
): Promise<SwitchContinuationApplyResult> {
  try {
    // A store double without the continuation surface (or an async-less host)
    // reconciles nothing rather than failing the committed switch.
    if (
      typeof store.cancelActiveWorkflowWorkItemsForTask !== "function" ||
      typeof store.listWorkflowWorkItemsForTask !== "function" ||
      typeof store.isActiveWorkflowWorkItemState !== "function"
    ) {
      return noOpResult(source);
    }

    // Resolve the target IR through the same definition read the seams use.
    const def = await store.getWorkflowDefinition(workflowId);
    if (!def || def.kind === "fragment") return noOpResult(source);
    let ir: WorkflowIr;
    try {
      ir = parseWorkflowIr(def.ir);
    } catch {
      // An unparseable target IR reconciles nothing; the switch itself already
      // validated through its own seam and must not be failed here.
      return noOpResult(source);
    }

    // The card row is read once: column for the audit metadata, pin fields for
    // the stale-pin clear. A missing (soft-deleted mid-switch) row reconciles
    // nothing and fabricates no evidence.
    const task = await store.getTask(taskId);
    if (!task) return noOpResult(source);

    const items = await store.listWorkflowWorkItemsForTask(taskId, { kinds: ["task"] });
    const active: SwitchContinuationRow[] = items
      .filter((item) => store.isActiveWorkflowWorkItemState(item.state))
      .map((item) => ({ id: item.id, nodeId: item.nodeId }));

    const decision = resolveSwitchContinuationReconciliation(ir, active);
    if (decision.retired.length === 0) {
      // Idempotence: the reconciling seam delegates to the bare seam first, so a
      // second call with nothing left to retire must write NOTHING at all.
      return { ...noOpResult(source), keptCount: decision.kept.length };
    }

    // Retire ONLY the undeclared rows; declared-node siblings survive via excludeIds.
    await store.cancelActiveWorkflowWorkItemsForTask(taskId, {
      kinds: ["task"],
      excludeIds: decision.kept.map((row) => row.id),
      lastError: SWITCH_CONTINUATION_RETIRED_LAST_ERROR,
    });

    // Sibling half of the class: a pin naming a node the target IR omits is stale
    // the moment the switch commits. Clear all three pin fields together.
    let pinCleared = false;
    const pinnedNodeId = task.workflowIrPinNodeId;
    if (pinnedNodeId && !ir.nodes.some((node) => node.id === pinnedNodeId)) {
      await store.updateTask(taskId, {
        workflowIrPin: null,
        workflowIrPinNodeId: null,
        workflowIrPinColumnId: null,
      });
      pinCleared = true;
    }

    const fromColumn = String(task.column);
    const targetColumn = resolveSwitchReconciliation(ir, fromColumn).targetColumn;
    const undeclaredNodeIds = [...new Set(decision.retired.map((row) => row.nodeId))];

    /*
    AWAITED bounded emission, mirroring the sibling `task:workflow-switch-torn` in
    workflow-definitions.ts: the claim of this branch is that the retirement is a
    fact on disk, so the evidence is awaited before the switch returns; a hostile
    sink cannot stall the switch forever (the seam owns the wall-clock bound), and
    a non-recorded outcome is announced on the module log, never persisted as prose.
    Metadata is a CLOSED set: ids/columns/counts/fixed enums only. Node ids are
    ids; verdict text, error prose, and payload text never enter the row.
    */
    const auditResult = await emitBoundedRunAuditWithOutcome(store, {
      taskId,
      agentId: "system",
      runId: `workflow-switch-continuation-${taskId}`,
      domain: "database",
      mutationType: "task:workflow-switch-continuation",
      target: taskId,
      metadata: {
        workflowId,
        fromColumn,
        targetColumn,
        retiredCount: decision.retired.length,
        keptCount: decision.kept.length,
        undeclaredNodeIds: undeclaredNodeIds.slice(0, UNDECLARED_NODE_IDS_METADATA_CAP),
        pinCleared,
        outcome: "retired",
        source,
      },
    });
    if (auditResult.outcome !== "recorded") {
      switchContinuationLog.warn(
        `[workflow-switch-continuation] audit ${auditResult.outcome} task=${taskId} workflow=${workflowId}`,
      );
    }

    // One History sentence on the card, written ONLY because a retirement landed.
    await store.logEntry(
      taskId,
      `Workflow switch to '${workflowId}' retired continuation`,
      `retired node(s): ${undeclaredNodeIds.join(", ")}`,
    );

    return {
      retiredCount: decision.retired.length,
      keptCount: decision.kept.length,
      undeclaredNodeIds,
      pinCleared,
      source,
    };
  } catch {
    // Fail-safe: never throw out of a switch that already committed its selection.
    return noOpResult(source);
  }
}