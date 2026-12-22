/*
FNXC:QueueBoostService 2026-12-18-04:46:
RUFU-1089: the coordination lanes (pi extension, task-scoped heartbeat, no-task coordination
heartbeat, dashboard chat) needed the FN-509 Boost lever without growing a second writer of queue
rank, a second lane verdict, or a second authorization rule. This module is that ONE shared
service: it owns the authorization rule, calls the single existing lane verdict
(`resolveQueuePresence`), calls the single existing writer (`store.boostTask` -> `boostTaskImpl`)
exactly once, and emits exactly one bounded run-audit row per agent-surface attempt.

Placement decision (stated because Step 1 of RUFU-1089 allowed either side): the audit emit lives
HERE, beside the authorization rule, NOT inside `boostTaskImpl` in task-queue-order-ops.ts. The
rank-minting writer stays in `boostTaskImpl`; the separate bounded shape-only repair never allocates
a sequence. The dashboard route, the landed CLI transport (`runTaskBoost`, commit 20c0e3ccf1) and the auto-fall courtesy
(`autoBoostFallenTaskImpl`) keep calling `store.boostTask` directly and are NOT rewired. The audit
row therefore covers AGENT-SURFACE attempts only - a deliberate scoping, because those are the
attempts whose "I boosted it and nothing happened" question had no answer anywhere.

Rank-is-not-a-permission-to-start (CEO decision 2026-12-07): raising a card's rank never starts
it. There is deliberately no start-now lever here or anywhere else; the comparator invariant in
`compareTasksByQueueOrder` ("it is not permission to start") is the contract this service
preserves. A coordinator that cannot start a card names its lane's slot holder (RUFU-372 capacity
diagnostic) and removes the gate holding the slot - never bypasses the queue order.
*/
import type { TaskStore } from "../store.js";
import type { Task } from "../types.js";
import { emitBoundedRunAudit } from "../run-audit/emit-bounded-run-audit.js";
import { TaskNotFoundError } from "./errors.js";
import { resolveWorkflowIrForTask } from "../workflows/workflow-ir-resolver.js";
import { resolveFollowUpColumnFlagMap } from "./follow-up-ops.js";
import {
  resolveQueuePresence,
  type QueueUnavailableReason,
  type TaskQueueBoost,
} from "../tasks/task-queue-order.js";
import { readQueueRank, type QueueStandingRankResult } from "../tasks/task-queue-standing.js";
import type { BoostTaskRefusalReason } from "./task-queue-order-ops.js";

/** Who is asking. `operator` surfaces (dashboard, CLI) are not agent-surface callers of this
 *  service; it exists for agent sessions, whose principal is always `agent`. The kind is recorded
 *  on the audit row so a future operator-driven caller stays distinguishable. */
export type QueueBoostPrincipalKind = "operator" | "agent";

export interface QueueBoostPrincipal {
  kind: QueueBoostPrincipalKind;
  /**
   * The card this agent principal is bound to (its session task). Non-empty means the agent may
   * boost THAT card only; empty/undefined means an unbound coordination principal (coordination
   * heartbeat, project-scoped chat) which may boost any eligible card.
   */
  boundTaskId?: string;
  /** Attributed on the audit row when the surface knows it. */
  agentId?: string;
  /** Heartbeat run id when the surface knows it; a synthetic id is minted otherwise. */
  runId?: string;
}

/*
FNXC:QueueBoostService 2026-12-18-04:46:
The lane verdict, produced ONCE and consumed by both the dashboard route and every agent tool.
Field set is EXACTLY what the dashboard boost route passed before this service existed
(`column`, `columnFlags`, `isActive: false`, `isDeleted`) so the verdict cannot drift between the
two surfaces; liveness is deliberately left to `boostTaskImpl`, which re-reads it under the row
lock and answers `active`. Flags come from `resolveFollowUpColumnFlagMap` (the already-exported
map that carries `manualIntake`); no new intake or flag derivation is legal anywhere.
*/
export type QueueBoostGateVerdict =
  | { ok: true; workflowId: string; column: string }
  | { ok: false; reason: "no-queue"; presenceReason: QueueUnavailableReason | null };

/** Resolve the effective workflow, the lane flags and the queue-presence verdict for one card.
 *  A missing card answers `no-queue` here; callers that must report `not-found` honestly check
 *  existence before calling (as `applyQueueBoostAsAgent` does). */
export async function evaluateBoostGate(store: TaskStore, taskId: string): Promise<QueueBoostGateVerdict> {
  const task = await store.getTask(taskId);
  if (!task) return { ok: false, reason: "no-queue", presenceReason: null };

  const selection = await store.getTaskWorkflowSelectionAsync?.(task.id);
  const workflowId = selection?.workflowId ?? (await store.getDefaultWorkflowId?.()) ?? "builtin:coding";

  const ir = await resolveWorkflowIrForTask(store, task.id);
  const flagMap = resolveFollowUpColumnFlagMap(ir);
  const columnFlags = flagMap.get(task.column);

  const presence = resolveQueuePresence({
    column: task.column,
    ...(columnFlags ? { columnFlags } : {}),
    isActive: false,
    isDeleted: Boolean(task.deletedAt),
  });
  if (!presence.hasQueue) {
    return { ok: false, reason: "no-queue", presenceReason: presence.reason };
  }
  return { ok: true, workflowId, column: task.column };
}

/** The closed refusal vocabulary of an agent-surface boost attempt: the five writer refusals
 *  inherited verbatim plus the one new authorization refusal this service introduces. */
export type QueueBoostRefusalReason = BoostTaskRefusalReason | "foreign-card";

export type QueueBoostAuditOutcome = "granted" | "idempotent" | "repaired-encoding" | "refused";

export interface QueueBoostAttemptInput {
  /** The card to boost. */
  taskId: string;
  /** Caller-supplied idempotency key, forwarded verbatim to the single writer. */
  requestId: string;
  principal: QueueBoostPrincipal;
}

export type QueueBoostAttemptResult =
  | {
      ok: true;
      outcome: QueueBoostAuditOutcome;
      taskId: string;
      task: Task;
      boost: TaskQueueBoost;
      /** Dispatch-order rank AFTER the write, best-effort: null when the read was unavailable.
       *  Absence reads as "not measured", never as rank 1 (the RUFU-372 honest-absence rule). */
      rank: QueueStandingRankResult;
    }
  | {
      ok: false;
      reason: QueueBoostRefusalReason;
      taskId: string;
    };

/*
FNXC:QueueBoostService 2026-12-18-04:46:
The audit row's fallback attribution. Every agent surface that reaches this service knows its
agent id (extension principal, heartbeat agentId, chat gate context); the fallback exists only so
a row is never lost to a missing attribution, and it is a fixed literal, never prose.
*/
const QUEUE_BOOST_FALLBACK_AGENT_ID = "queue-boost-surface";

/**
 * The ONE agent-surface boost path: authorization rule, shared lane verdict, the single writer
 * call, and exactly one bounded audit row per attempt. It never calls `updateTask` and never
 * touches `queueBoost` directly.
 */
export async function applyQueueBoostAsAgent(
  store: TaskStore,
  input: QueueBoostAttemptInput,
): Promise<QueueBoostAttemptResult> {
  const { taskId, requestId, principal } = input;

  const emit = (outcome: QueueBoostAuditOutcome, refusalReason?: QueueBoostRefusalReason, rank?: QueueStandingRankResult) => {
    // Fire-and-forget through the FN-9177 bounded core seam: an absent, throwing, rejecting or
    // hanging sink changes neither the boost outcome nor the refusal the caller sees.
    void emitBoundedRunAudit(store, {
      taskId,
      agentId: principal.agentId ?? QUEUE_BOOST_FALLBACK_AGENT_ID,
      runId: principal.runId ?? `queue-boost-${taskId}-${Date.now()}`,
      domain: "database",
      mutationType: "task:queue-boost-attempt",
      target: taskId,
      metadata: {
        taskId,
        outcome,
        principalKind: principal.kind,
        bound: Boolean(principal.boundTaskId),
        ...(refusalReason ? { refusalReason } : {}),
        ...(outcome === "granted" || outcome === "idempotent" || outcome === "repaired-encoding" ? rankCounts(rank) : {}),
      },
    });
  };

  /*
  FNXC:QueueBoostService 2026-12-18-04:46:
  AUTHORIZATION RULE, encoded once (RUFU-281 classification, deliberate deviation from pause/unpause):
  - operator principal: any eligible card.
  - agent principal bound to a card (boundTaskId non-empty): THAT card only, else refuse
    `foreign-card`.
  - agent principal with no bound card (coordination heartbeat, project-scoped chat): any eligible
    card.

  The deviation from pause/unpause is deliberate and belongs in the RUFU-281 census: pause/unpause
  are `target-forced` because a pause touches only its own card, so there is nothing to protect
  with a refusal. Boost is `refuses` instead, because reordering ONE card demotes every sibling in
  that lane - a foreign-card rank change is a real side effect on other cards, so it needs an
  explicit refusal, not a forced target.
  */
  if (principal.kind === "agent" && principal.boundTaskId && principal.boundTaskId !== taskId) {
    emit("refused", "foreign-card");
    return { ok: false, reason: "foreign-card", taskId };
  }

  /*
  Existence/deletion is checked here so the refusal vocabulary stays honest: a missing card must
  read `not-found`, not `no-queue`. The writer re-checks both under its row lock, so a card that
  disappears between this read and the write still refuses with the writer's own reason.

  FNXC:QueueBoostService 2026-12-18-07:20 (RUFU-1089):
  The real store's `getTask` THROWS the typed `TaskNotFoundError` for a missing id (routes map it to
  404); a fake store may answer null. Both shapes mean the same refusal here, so the throw is
  converted and any other error still propagates - swallowing an infrastructure failure would turn a
  database outage into a false `not-found`.
  */
  let current: Task | null;
  try {
    current = await store.getTask(taskId, { includeDeleted: true });
  } catch (error) {
    if (error instanceof TaskNotFoundError) {
      current = null;
    } else {
      throw error;
    }
  }
  if (!current) {
    emit("refused", "not-found");
    return { ok: false, reason: "not-found", taskId };
  }
  if (current.deletedAt) {
    emit("refused", "deleted");
    return { ok: false, reason: "deleted", taskId };
  }

  const gate = await evaluateBoostGate(store, taskId);
  if (!gate.ok) {
    emit("refused", "no-queue");
    return { ok: false, reason: "no-queue", taskId };
  }

  // The single writer call. Never a second path into `queueBoost`.
  const outcome = await store.boostTask(taskId, { requestId, workflowId: gate.workflowId });
  if (!outcome.ok) {
    emit("refused", outcome.reason);
    return { ok: false, reason: outcome.reason, taskId };
  }

  const auditOutcome: QueueBoostAuditOutcome = outcome.repairedEncoding
    ? "repaired-encoding"
    : outcome.idempotent
      ? "idempotent"
      : "granted";

  /*
  Rank facts for the readable answer and the audit metadata, best-effort AFTER the committed
  write. A failed or unavailable rank read omits the counts; it never fails the boost and never
  substitutes a guessed position.
  */
  const rank = await readQueueRank(store, outcome.task).catch(() => ({
    measured: false as const,
    reason: "read-failed" as const,
  }));

  emit(auditOutcome, undefined, rank);

  return {
    ok: true,
    outcome: auditOutcome,
    taskId,
    task: outcome.task,
    boost: outcome.boost,
    rank,
  };
}

/** ids/counts-only projection of a rank read for the audit row; an unavailable OR absent read contributes
 *  no keys at all (absence is "not measured", never zero). */
function rankCounts(rank: QueueStandingRankResult | undefined): Record<string, unknown> {
  if (!rank || !rank.measured) return {};
  const counts: Record<string, unknown> = { located: rank.located };
  if (rank.located && rank.aheadCount !== null && rank.behindCount !== null) {
    counts.cardsAhead = rank.aheadCount;
    counts.cardsBehind = rank.behindCount;
  }
  return counts;
}