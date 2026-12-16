import { AgentStore } from "../agents/agent-store.js";
import { MessageStore } from "../stores/message-store.js";
import { resolveWorkflowIrForTask, type WorkflowIrResolverStore } from "../workflows/workflow-ir-resolver.js";
import { resolveLifecycleColumns } from "../workflows/workflow-lifecycle-traits.js";
import { workflowPlansInColumn } from "../workflows/workflow-transitions.js";
import type { WorkflowIr, WorkflowIrColumn } from "../workflows/workflow-ir-types.js";
import type { AsyncDataLayer } from "../postgres/data-layer.js";
import type { Agent } from "../types.js";
import type { RunAuditEventInput } from "../types.js";
import type { WorkflowStepResult } from "../types/workflow/workflow-steps.js";
import { emitBoundedRunAudit } from "../run-audit/emit-bounded-run-audit.js";
import {
  deliverTaskComment,
  resolveTaskCommentRecipient,
  taskCommentDeliveryId,
  type TaskCommentColumnBinding,
  type TaskCommentDeliveryInput,
  type TaskCommentDeliveryResult,
  type TaskCommentIntent,
  type TaskCommentLane,
  type TaskCommentMessageSink,
} from "./task-comment-delivery.js";
import {
  applySpecChangeReentry,
  type SpecChangeReentryRefusal,
  type SpecChangeReplanOutcome,
} from "./task-spec-change-reentry.js";

/*
FNXC:CommentDelivery 2026-09-27-18:05 (RUFU-259):
Every write surface used to hand its comment straight to a wake helper and report success. This module
is the one place that turns "a comment row was appended" into "an agent was given the body": it reads
the lane state a comment write needs — the durable agent list, the selected workflow's column bindings,
the messaging transport — and then defers the actual write and reporting to the pure seam in
`task-comment-delivery.js`.

It lives in core rather than the dashboard because the CLI writes comments too, and a fix that only
taught the dashboard to deliver would leave `fn task comment`/`fn task steer` in the old lossy shape.
Wake policy stays with the caller: the dashboard passes its own heartbeat trigger as `onRouted` because
only it holds a heartbeat monitor, while the CLI has no in-process engine and relies on the durable
inbox row plus the operator notice.
*/

/** The task facts the resolver needs; a plain subset so a caller may pass a hydrated task or a row. */
export interface TaskCommentTaskFacts {
  id: string;
  /** Board column the card sits in when the comment is written. */
  column?: string;
  assignedAgentId?: string | null;
  /** A card with its own model lane selection makes a `defer` column binding yield. */
  modelId?: string;
  /*
  FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
  The re-entry guards read the card's own state. Optional so every pre-existing caller keeps working;
  a hydrated `Task` carries all of them, and a caller that passes only the routing subset simply gets
  the conservative dispositions (a missing status/approval evidence reads `not-applicable`, never a
  false requeue).
  */
  status?: string | null;
  userPaused?: boolean;
  paused?: boolean;
  sessionFile?: string | null;
  approvedPlanFingerprint?: string | null;
  awaitingApprovalReason?: string | null;
  workflowStepResults?: WorkflowStepResult[];
}

/** The store capabilities the host needs. `TaskStore` satisfies all of them. */
export interface TaskCommentStoreHost {
  getAsyncLayer?: () => AsyncDataLayer | null | undefined;
  getFusionDir?: () => string;
  getRootDir?: () => string;
  /** The bounded run-audit sink and the card-log writer; both optional — delivery must not need them. */
  recordRunAuditEvent?: (input: RunAuditEventInput) => unknown;
  logEntryOnce?: (
    id: string,
    input: { action: string; outcome?: string; dedupeKey: string; windowMs: number },
  ) => Promise<unknown>;
  /*
  FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
  The inline re-entry write. Optional: a host without it reports `store-capability-missing` and the
  bounded sweep stays the recovery owner — delivery never depends on the repair landing inline.
  */
  updateTask?: (id: string, patch: Record<string, unknown>) => Promise<unknown>;
}

export interface DeliverTaskCommentFromStoreInput {
  store: TaskCommentStoreHost;
  task: TaskCommentTaskFacts;
  comment: TaskCommentDeliveryInput["comment"];
  source: TaskCommentDeliveryInput["source"];
  /**
   * FNXC:CommentDelivery 2026-12-16-12:43 (RUFU-816): defaults to `"note"` — every existing caller keeps
   * its exact behavior. `"spec-change"` widens the planning-side column set (see
   * `commentPlanningColumnIds`) and walks the work-side recipient rungs past non-planning agents.
   */
  intent?: TaskCommentIntent;
  /**
   * Called after a successful routing with the recipient, so the host can wake it. The durable inbox
   * row is already written when this runs, so a host that cannot wake (the CLI) simply omits it.
   */
  onRouted?: (recipientAgentId: string, result: TaskCommentDeliveryResult) => void | Promise<void>;
  /*
  FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
  An explicit message sink for hosts and tests that already own one. `undefined` keeps the pre-existing
  construction from the store's async layer; an explicit value (including `null`) replaces it, so the
  full delivered-path can be exercised without a database-backed layer. Production callers never pass it.
  */
  messageSink?: TaskCommentMessageSink | null;
  /*
  FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
  An explicit agent roster for hosts and tests that already own the roster read (the store-derived
  query is SQL-backed and unavailable to a database-free test). `undefined` keeps the pre-existing
  AgentStore lookup; production callers never pass it.
  */
  agentPool?: readonly Agent[];
}

/**
 * The columns that hold a card *before* work starts, in declaration order.
 *
 * FNXC:CommentDelivery 2026-09-27-18:20 (RUFU-259): the test is POSITIONAL, not "does this column
 * carry the hold trait": a hold that sits AFTER wip is a review-side dwell (an approved-then-held
 * card), and routing an operator's note about in-flight work to the planner would put the body where
 * nobody is looking for it. A hold before wip is the planning dwell, and the agent bound to either of
 * these columns is the workflow's planner.
 */
function planningColumnIds(ir: WorkflowIr, columns: readonly WorkflowIrColumn[]): string[] {
  const roles = resolveLifecycleColumns(ir);
  if (!roles) return [];
  const indexOf = (id: string | undefined): number =>
    id === undefined ? -1 : columns.findIndex((column) => column.id === id);
  const ids = roles.intake ? [roles.intake] : [];
  const wipIndex = indexOf(roles.wip);
  const holdIndex = indexOf(roles.hold);
  if (holdIndex >= 0 && wipIndex >= 0 && holdIndex < wipIndex && roles.hold) ids.push(roles.hold);
  return ids;
}

/*
FNXC:CommentDelivery 2026-12-16-12:43 (RUFU-816):
The planning-side column set for a comment's lane resolution. For a `note` it is exactly the positional
lifecycle placement above — the design intent stands untouched: a hold AFTER wip is a review-side dwell
and is never a planning lane for an in-flight note. For a `spec-change` request the set is widened with
every column the selected workflow ACTUALLY PLANS in (`workflowPlansInColumn`), because the symptom
shape is a card sitting in a ready lane its own workflow draws planning nodes in (the built-in `todo`
lane): position alone called that column "work", and the operator's spec correction was routed to the
executor. The widened set feeds BOTH the lane computation and the planning-lane binding lookup, so a
binding drawn on a plan-in-place column is found as the planning owner.
*/
export function commentPlanningColumnIds(
  ir: WorkflowIr,
  columns: readonly WorkflowIrColumn[],
  intent: TaskCommentIntent,
): string[] {
  const ids = planningColumnIds(ir, columns);
  if (intent !== "spec-change") return ids;
  const widened = new Set(ids);
  for (const column of columns) {
    if (workflowPlansInColumn(ir, column.id)) widened.add(column.id);
  }
  return [...widened];
}

/** Read the card's column bindings and lane from its own selected workflow IR. */
async function resolveColumnContext(
  store: TaskCommentStoreHost & Partial<WorkflowIrResolverStore>,
  task: TaskCommentTaskFacts,
  intent: TaskCommentIntent,
): Promise<{
  columnBinding: TaskCommentColumnBinding | null;
  workflowBinding: TaskCommentColumnBinding | null;
  lane: TaskCommentLane;
  /*
  FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
  Whether the card's current column carries a terminal role (complete/archived). The re-entry guards
  must never touch a terminal card, and this is the one place that already reads the lifecycle roles.
  A MEASURED answer is `true`/`false`; `undefined` means the lane could not be measured at all (the
  fail-soft `catch`), and the re-entry guard is conservative there: an unmeasured lane is never read
  as "not terminal" (RUFU-816 code review P2). The no-IR early return keeps `false` — a card with no
  workflow has no complete-role column to be in, so the absence is honest, not unmeasured.
  */
  terminalColumn: boolean | undefined;
}> {
  const toBinding = (column: WorkflowIrColumn | undefined): TaskCommentColumnBinding | null =>
    column?.agent ? { agentId: column.agent.agentId, mode: column.agent.mode } : null;
  try {
    const ir = await resolveWorkflowIrForTask(store as WorkflowIrResolverStore, task.id);
    const columns: readonly WorkflowIrColumn[] = ir?.version === "v2" ? ir.columns : [];
    if (!ir) return { columnBinding: null, workflowBinding: null, lane: "work", terminalColumn: false };
    const current = columns.find((candidate) => candidate.id === task.column);
    const planning = new Set(commentPlanningColumnIds(ir, columns, intent));
    const planningColumn = [...planning]
      .map((id) => columns.find((candidate) => candidate.id === id))
      .find((column) => column?.agent);
    const roles = resolveLifecycleColumns(ir);
    const terminalColumn = Boolean(
      current && roles && (current.id === roles.complete || current.id === roles.archived),
    );
    return {
      columnBinding: toBinding(current),
      workflowBinding: toBinding(planningColumn),
      lane: current ? (planning.has(current.id) ? "planning" : "work") : "work",
      terminalColumn,
    };
  } catch {
    // An unreadable workflow must not lose a comment: fall back to the unbound work lane. The
    // terminal-lane answer is UNKNOWN here (never a false "not terminal"), so the re-entry guard
    // refuses conservatively with lane-unknown while delivery itself completes.
    return { columnBinding: null, workflowBinding: null, lane: "work", terminalColumn: undefined };
  }
}

/**
 * Deliver one comment using whatever durable stores this project has.
 *
 * Fail-soft by design: an unreadable workflow, a missing PostgreSQL layer, or a throwing agent list
 * degrades the outcome (`no-message-store`, `unrouted`, `send-failed`) rather than throwing, because
 * the comment row itself is already committed by the time this runs and the operator's write must not
 * turn into a 500 over a delivery side-effect.
 */
export async function deliverTaskCommentFromStore(
  input: DeliverTaskCommentFromStoreInput,
): Promise<TaskCommentDeliveryResult> {
  const { store, task } = input;
  const asyncLayer = store.getAsyncLayer?.() ?? null;

  /*
  FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
  An explicit roster for hosts and tests that already own the agent list. `undefined` keeps the
  pre-existing AgentStore query (SQL-backed); production callers never pass it. The roster is copied so
  the resolver's ephemeral filter never mutates the caller's array.
  */
  let pool: Awaited<ReturnType<AgentStore["listAgents"]>> = [];
  if (input.agentPool) {
    pool = [...input.agentPool];
  } else {
    try {
      const agentStore = new AgentStore({
        rootDir: store.getFusionDir?.() ?? store.getRootDir?.() ?? ".fusion",
        asyncLayer: asyncLayer ?? undefined,
      });
      await agentStore.init();
      pool = await agentStore.listAgents();
    } catch {
      pool = [];
    }
  }

  const { columnBinding, workflowBinding, lane, terminalColumn } = await resolveColumnContext(
    store as TaskCommentStoreHost & Partial<WorkflowIrResolverStore>,
    task,
    input.intent ?? "note",
  );

  const recipient = resolveTaskCommentRecipient({
    assignedAgentId: task.assignedAgentId ?? null,
    columnBinding,
    workflowBinding,
    taskOwnAgentSetting: Boolean(task.modelId),
    lane,
    intent: input.intent ?? "note",
    pool,
  });

  const messageSink = input.messageSink !== undefined
    ? input.messageSink
    : (asyncLayer ? new MessageStore(null, { asyncLayer }) : null);
  // Bound method rather than the store object: the host interface declares the capability optionally,
  // so only the extracted function carries the guarantee that it exists.
  const logSink = store.logEntryOnce ? { logEntryOnce: store.logEntryOnce.bind(store) } : null;
  const result = await deliverTaskComment({
    taskId: task.id,
    comment: input.comment,
    recipient,
    source: input.source,
    intent: input.intent,
    messageSink,
    auditHost: store,
    logSink,
  });

  // Attach the display name from the pool the resolver already used, so text-answering surfaces can
  // report "delivered to Workflow Planner" instead of an opaque agent id.
  const recipientLabel = result.recipientAgentId
    ? pool.find((agent) => agent.id === result.recipientAgentId)?.name
    : undefined;
  if (recipientLabel) result.recipientLabel = recipientLabel;

  /*
  FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
  The inline re-entry half, applied HERE because this host is the single convergence point every write
  surface funnels through — one implementation, seven surfaces, and no route re-derives it. It runs
  only after a spec-change delivery resolved AND the message is durably written (`delivered` /
  `already-delivered`); every guard (user pause, live session, terminal lane, never-approved plan,
  already-queued) lives in the pure disposition, and the whole application is fail-soft: a missing
  capability or a throwing write is reported through `result.reentry` and the bounded sweep row, never
  thrown into the delivery funnel. The audit rows are ids/counts/fixed enums only (RUFU-816 AC4) and
  ride the bounded seam, so a hostile sink cannot alter the delivery result.
  */
  if ((input.intent ?? "note") === "spec-change"
    && (result.outcome === "delivered" || result.outcome === "already-delivered")) {
    const commentId = taskCommentDeliveryId(input.comment);
    let reentry: { applied: boolean; outcome: SpecChangeReplanOutcome; refusal?: SpecChangeReentryRefusal } | undefined;
    try {
      /*
      FNXC:SpecChangeReentry 2026-12-16-15:37 (RUFU-816):
      Code review P2: an UNMEASURED lane (the unreadable-IR fail-soft path) refuses the re-entry with
      the fixed lane-unknown token instead of reading "not terminal". The delivery itself is unaffected;
      the bounded sweep is the recovery owner once the lane becomes measurable again.
      */
      if (terminalColumn === undefined) {
        reentry = { applied: false, outcome: "held", refusal: "lane-unknown" };
      } else {
        const applied = await applySpecChangeReentry({
          store: store.updateTask ? { updateTask: (id, patch) => store.updateTask!(id, patch) } : {},
          taskId: task.id,
          task: {
            column: task.column ?? "",
            status: task.status,
            userPaused: task.userPaused,
            paused: task.paused,
            sessionFile: task.sessionFile,
            approvedPlanFingerprint: task.approvedPlanFingerprint,
            awaitingApprovalReason: task.awaitingApprovalReason,
            workflowStepResults: task.workflowStepResults,
            terminalLane: terminalColumn,
          },
          commentId,
          source: input.source,
          logSink,
        });
        reentry = { applied: applied.applied, outcome: applied.outcome, refusal: applied.refusal };
      }
    } catch {
      // The sweep is the recovery owner; a throwing apply must not fail the delivery result.
      reentry = { applied: false, outcome: "not-applicable", refusal: "write-failed" };
    }
    result.reentry = reentry;
    void emitBoundedRunAudit(store, {
      taskId: task.id,
      agentId: "task-spec-change-reentry",
      runId: `spec-change-reentry:${task.id}:${commentId}`,
      domain: "database",
      mutationType: reentry.applied ? "task:spec-change-reentry" : "task:spec-change-reentry-no-action",
      target: task.id,
      metadata: reentry.applied
        ? { taskId: task.id, column: task.column ?? "unknown", commentId, source: "inline", attempts: 1, outcome: "requeued" }
        : { taskId: task.id, column: task.column ?? "unknown", commentId, source: "inline", reason: reentry.refusal ?? "write-failed" },
    });
  }

  if (result.recipientAgentId && input.onRouted) {
    try {
      await input.onRouted(result.recipientAgentId, result);
    } catch {
      // A failed wake cannot un-deliver the message; the inbox row is the guarantee.
    }
  }

  return result;
}
