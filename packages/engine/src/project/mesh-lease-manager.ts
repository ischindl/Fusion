import { resolveReboundTarget, resolveWorkflowIrForTask, TransitionRejectionError } from "@fusion/core";
import type {
  AgentStore,
  CentralClaimStore,
  OwningNodeHandoffPolicy,
  RunMutationContext,
  Task,
  TaskStore,
} from "@fusion/core";
import type { NodeHealthMonitor } from "./node-health-monitor.js";
import { decideOwningNodeHandoff } from "./node-routing-policy.js";
import { createLogger } from "../logger.js";
import { createRunAuditor, generateSyntheticRunId } from "../util/run-audit.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";

const meshLeaseManagerLog = createLogger("mesh-lease-manager");

export interface MeshLeaseManagerOptions {
  taskStore: TaskStore;
  agentStore?: AgentStore;
  nodeHealthMonitor?: NodeHealthMonitor;
  getExecutingTaskIds?: () => Set<string>;
  localNodeId?: string;
  getHandoffPolicy?: () => Promise<OwningNodeHandoffPolicy | undefined>;
  centralClaimStore?: CentralClaimStore;
  projectId?: string;
}

export interface LeaseRecoveryContext {
  runContext?: RunMutationContext;
  preserveProgress?: boolean;
}

/*
FNXC:WorkflowLifecycleColumns 2026-07-27-23:20 (Phase B / U5):
The legacy rebound target — the builtin coding workflow's hold column. Used only
when the task's workflow resolves to no column vocabulary at all, where the
conservative choice is to preserve today's behavior exactly rather than guess.
*/
const LEGACY_REBOUND_COLUMN = "todo";

export class MeshLeaseManager {
  constructor(private readonly options: MeshLeaseManagerOptions) {}

  /*
  FNXC:WorkflowLifecycleColumns 2026-07-27-23:20 (Phase B / U5):
  Where a recovered lease rebounds to. KTD-10 ordering via `resolveReboundTarget`
  (hold → intake → first column) — the same helper self-healing.ts:714 already
  uses for "requeue a recovered card", so the two recovery paths cannot drift.

  Resolved ONCE per recovery and threaded to both the move and the audit
  metadata. They were previously two independent `=== "todo"` comparisons that
  could disagree, which is how the audit came to claim a card landed in `todo`
  when the workflow has no such column.

  Fail-soft: any resolution failure falls back to the legacy literal, since a
  lease recovery must not be abandoned because a workflow lookup failed.
  */
  private async resolveReboundColumn(taskId: string): Promise<string> {
    try {
      const ir = await resolveWorkflowIrForTask(this.options.taskStore, taskId);
      return resolveReboundTarget(ir) ?? LEGACY_REBOUND_COLUMN;
    } catch {
      return LEGACY_REBOUND_COLUMN;
    }
  }

  private staleThresholdMs(agentHeartbeatTimeoutMs?: number): number {
    return Math.max((agentHeartbeatTimeoutMs ?? 60_000) * 2, 120_000);
  }

  async isLeaseRecoverable(task: Task, now = Date.now()): Promise<{ recoverable: boolean; reason?: string }> {
    if (!task.checkedOutBy) {
      return { recoverable: false, reason: "no_lease" };
    }

    if (this.options.getExecutingTaskIds?.().has(task.id)) {
      return { recoverable: false, reason: "active_local_execution" };
    }

    if (task.checkoutNodeId && this.options.nodeHealthMonitor) {
      const status = this.options.nodeHealthMonitor.getNodeHealth(task.checkoutNodeId);
      if (status === "offline" || status === "error") {
        return { recoverable: true, reason: `owner_node_${status}` };
      }
    }

    const renewedAtIso = task.checkoutLeaseRenewedAt ?? task.checkedOutAt;
    if (!renewedAtIso) {
      return { recoverable: false, reason: "lease_never_renewed" };
    }

    let heartbeatTimeoutMs = 60_000;
    let ownerLastHeartbeatAt: string | undefined;
    if (this.options.agentStore && task.checkedOutBy) {
      const owner = await this.options.agentStore.getAgent(task.checkedOutBy);
      if (owner?.runtimeConfig && typeof owner.runtimeConfig.heartbeatTimeoutMs === "number") {
        heartbeatTimeoutMs = owner.runtimeConfig.heartbeatTimeoutMs;
      }
      ownerLastHeartbeatAt = owner?.lastHeartbeatAt;
    }

    const staleMs = this.staleThresholdMs(heartbeatTimeoutMs);
    const renewedAtMs = Date.parse(renewedAtIso);
    if (!Number.isFinite(renewedAtMs) || now - renewedAtMs < staleMs) {
      return { recoverable: false, reason: "lease_not_stale" };
    }

    if (!ownerLastHeartbeatAt) {
      return { recoverable: true, reason: "owner_heartbeat_missing" };
    }

    const ownerHeartbeatMs = Date.parse(ownerLastHeartbeatAt);
    if (!Number.isFinite(ownerHeartbeatMs) || now - ownerHeartbeatMs >= staleMs) {
      return { recoverable: true, reason: "owner_heartbeat_stale" };
    }

    return { recoverable: false, reason: "owner_heartbeat_fresh" };
  }

  private createAuditor(task: Task) {
    return createRunAuditor(this.options.taskStore, {
      runId: generateSyntheticRunId("mesh-lease", task.id),
      agentId: "mesh-lease-manager",
      taskId: task.id,
      taskLineageId: task.lineageId,
      phase: "recover-unreachable-owner-lease",
    });
  }

  private async emitLeaseAudit(
    task: Task,
    type:
      | "task:auto-recover-lease-released"
      | "task:auto-recover-lease-already-healed"
      | "task:auto-recover-lease-foreign-owner"
      | "task:auto-recover-lease-central-unavailable"
      | "task:auto-recover-lease-partial-write"
      | "task:auto-recover-lease-reconciled",
    metadata: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.createAuditor(task).database({
        type,
        target: task.id,
        metadata: {
          taskId: task.id,
          projectId: this.options.projectId ?? null,
          ...metadata,
        },
      });
    } catch (error) {
      meshLeaseManagerLog.warn(
        `mesh-lease: failed to emit ${type} for taskId=${task.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async clearLocalLease(
    task: Task,
    reason: string,
    context: LeaseRecoveryContext,
    nextEpoch: number,
    reboundColumn: string,
  ): Promise<{ moved: boolean }> {
    await this.options.taskStore.updateTask(
      task.id,
      {
        checkedOutBy: null,
        checkedOutAt: null,
        checkoutNodeId: null,
        checkoutRunId: null,
        checkoutLeaseRenewedAt: null,
        checkoutLeaseEpoch: nextEpoch,
      },
      context.runContext,
    );
    await this.options.taskStore.logEntry(
      task.id,
      "Recovered abandoned lease",
      `${reason}; epoch=${nextEpoch}`,
      context.runContext,
    );
    if (task.column === reboundColumn) return { moved: false };
    /*
    FNXC:LifecycleContainment 2026-12-19-16:25 (RUFU-1131): the rebound move declares its automatic
    source explicitly. RUFU-1131 closed the option-less fail-open route at the store authority, so an
    undeclared backward rebound would be REFUSED (F5/F2) inside this recovery path; declaring the
    engine source makes the provenance honest, and the catch below converts any residual authority
    refusal into the retained disposition — the lease clear above already landed and is the
    recovery's essential write.
    */
    try {
      await this.options.taskStore.moveTask(task.id, reboundColumn, {
        preserveProgress:
          context.preserveProgress ??
          (task.currentStep > 0 || task.steps.some((step) => step.status !== "pending")),
        moveSource: "engine",
      });
      return { moved: true };
    } catch (error) {
      /*
      FNXC:LifecycleContainment 2026-12-19-16:25 (RUFU-1131):
      The lease recovery's rebound move derives the option-less `engine` default, and RUFU-1131 closed
      the fail-open route at the move authority: an undeclared automatic backward move is now REFUSED
      (F5 for WIP -> hold, F2 for a review-class lane stepping back more than one rank). The lease
      clear above is the recovery's essential write and already landed, so the refusal is not a
      partial-write failure and must not trigger the caller's retry: the card is retained in its lane
      with its checkout identity and step progress intact, and the card's History line says so.
      */
      if (!(error instanceof TransitionRejectionError)) throw error;
      await this.options.taskStore.logEntry(
        task.id,
        "Lease recovered in place",
        `The automatic rebound to '${reboundColumn}' was refused by the move authority (${error.rejection.code}); the card keeps its lane, checkout pointers and step progress [RUFU-1131]`,
        context.runContext,
      ).catch(() => undefined);
      return { moved: false };
    }
  }

  private async releaseCentralClaim(task: Task, reason: string, nextEpoch: number): Promise<"released" | "already-healed" | "foreign-owner" | "unavailable"> {
    const { centralClaimStore, projectId } = this.options;
    if (!centralClaimStore || !projectId || !task.checkedOutBy || !task.checkoutNodeId) {
      return "released";
    }

    const tryRelease = () =>
      centralClaimStore.releaseTaskClaim({
        projectId,
        taskId: task.id,
        nodeId: task.checkoutNodeId!,
        agentId: task.checkedOutBy!,
      });

    try {
      const released = await tryRelease();
      if (released.ok) {
        return "released";
      }
      if (released.reason === "not_found") {
        await this.emitLeaseAudit(task, "task:auto-recover-lease-already-healed", {
          priorEpoch: task.checkoutLeaseEpoch ?? 0,
          nextEpoch,
          reason,
        });
        return "already-healed";
      }
      await this.emitLeaseAudit(task, "task:auto-recover-lease-foreign-owner", {
        priorEpoch: task.checkoutLeaseEpoch ?? 0,
        nextEpoch,
        reason,
        centralOwnerNodeId: released.current?.ownerNodeId ?? null,
        centralOwnerAgentId: released.current?.ownerAgentId ?? null,
        centralOwnerRunId: released.current?.ownerRunId ?? null,
        centralLeaseEpoch: released.current?.leaseEpoch ?? null,
      });
      return "foreign-owner";
    } catch (_error) {
      await new Promise((resolve) => setTimeout(resolve, 120));
      try {
        const released = await tryRelease();
        if (released.ok) {
          return "released";
        }
        if (released.reason === "not_found") {
          await this.emitLeaseAudit(task, "task:auto-recover-lease-already-healed", {
            priorEpoch: task.checkoutLeaseEpoch ?? 0,
            nextEpoch,
            reason,
          });
          return "already-healed";
        }
        await this.emitLeaseAudit(task, "task:auto-recover-lease-foreign-owner", {
          priorEpoch: task.checkoutLeaseEpoch ?? 0,
          nextEpoch,
          reason,
          centralOwnerNodeId: released.current?.ownerNodeId ?? null,
          centralOwnerAgentId: released.current?.ownerAgentId ?? null,
          centralOwnerRunId: released.current?.ownerRunId ?? null,
          centralLeaseEpoch: released.current?.leaseEpoch ?? null,
        });
        return "foreign-owner";
      } catch (retryError) {
        await this.emitLeaseAudit(task, "task:auto-recover-lease-central-unavailable", {
          priorEpoch: task.checkoutLeaseEpoch ?? 0,
          nextEpoch,
          reason,
          error: retryError instanceof Error ? retryError.message : String(retryError),
        });
        meshLeaseManagerLog.warn(
          `mesh-lease: central release unavailable for taskId=${task.id}: ${retryError instanceof Error ? retryError.message : String(retryError)}`,
        );
        return "unavailable";
      }
    }
  }

  async reconcileLeaseRow(taskId: string): Promise<boolean> {
    const task = await this.options.taskStore.getTask(taskId);
    const { centralClaimStore, projectId } = this.options;
    if (!task || !centralClaimStore || !projectId) {
      return false;
    }

    const claim = await centralClaimStore.getTaskClaim(projectId, taskId);
    const localHasOwner = Boolean(task.checkedOutBy || task.checkoutNodeId);

    if (!claim && localHasOwner) {
      const nextEpoch = (task.checkoutLeaseEpoch ?? 0) + 1;
      await this.options.taskStore.updateTask(task.id, {
        checkedOutBy: null,
        checkedOutAt: null,
        checkoutNodeId: null,
        checkoutRunId: null,
        checkoutLeaseRenewedAt: null,
        checkoutLeaseEpoch: nextEpoch,
      });
      await this.emitLeaseAudit(task, "task:auto-recover-lease-reconciled", {
        direction: "central-cleared->local-cleared",
        priorEpoch: task.checkoutLeaseEpoch ?? 0,
        nextEpoch,
      });
      return true;
    }

    if (claim && !localHasOwner) {
      const status = this.options.nodeHealthMonitor?.getNodeHealth(claim.ownerNodeId);
      const staleCutoff = this.staleThresholdMs();
      const renewedAtMs = Date.parse(claim.leaseRenewedAt);
      const staleByTime = Number.isFinite(renewedAtMs) && Date.now() - renewedAtMs > staleCutoff;
      if (status === "offline" || status === "error" || staleByTime) {
        const released = await centralClaimStore.releaseTaskClaim({
          projectId,
          taskId,
          nodeId: claim.ownerNodeId,
          agentId: claim.ownerAgentId,
        });
        if (released.ok || released.reason === "not_found") {
          await this.emitLeaseAudit(task, "task:auto-recover-lease-reconciled", {
            direction: "local-cleared->central-cleared",
            priorEpoch: task.checkoutLeaseEpoch ?? 0,
            nextEpoch: task.checkoutLeaseEpoch ?? 0,
            staleByTime,
            ownerNodeHealth: status ?? null,
          });
          return true;
        }
      }
      return false;
    }

    if (!claim && !localHasOwner) {
      return true;
    }

    if (
      claim &&
      task.checkedOutBy === claim.ownerAgentId &&
      task.checkoutNodeId === claim.ownerNodeId &&
      (task.checkoutLeaseEpoch ?? 0) === claim.leaseEpoch
    ) {
      return true;
    }

    await this.emitLeaseAudit(task, "task:auto-recover-lease-foreign-owner", {
      priorEpoch: task.checkoutLeaseEpoch ?? 0,
      nextEpoch: task.checkoutLeaseEpoch ?? 0,
      reason: "split-brain-owner-mismatch",
      centralOwnerNodeId: claim?.ownerNodeId ?? null,
      centralOwnerAgentId: claim?.ownerAgentId ?? null,
      centralLeaseEpoch: claim?.leaseEpoch ?? null,
      localOwnerNodeId: task.checkoutNodeId ?? null,
      localOwnerAgentId: task.checkedOutBy ?? null,
    });
    return false;
  }

  async recoverAbandonedLease(taskId: string, reason: string, context: LeaseRecoveryContext = {}): Promise<boolean> {
    const task = await this.options.taskStore.getTask(taskId);
    if (!task) return false;

    const stale = await this.isLeaseRecoverable(task);
    if (!stale.recoverable) {
      return false;
    }

    const isUnreachableOwnerReason = stale.reason === "owner_node_offline" || stale.reason === "owner_node_error";
    const ownerNodeId = task.checkoutNodeId;
    const localNodeId = this.options.localNodeId ?? "local";
    const preRecoveryOwnerHealth =
      task.checkoutNodeId && this.options.nodeHealthMonitor
        ? this.options.nodeHealthMonitor.getNodeHealth(task.checkoutNodeId)
        : undefined;
    const normalizedOwnerNodeHealth =
      preRecoveryOwnerHealth === "offline" || preRecoveryOwnerHealth === "error" || preRecoveryOwnerHealth === "online"
        ? preRecoveryOwnerHealth
        : "unknown";
    const ownerNodeHealth = stale.reason === "owner_node_error" ? "error" : "offline";
    const previousOwnerAgentId = task.checkedOutBy;
    const previousColumn = task.column;
    const auditor = this.createAuditor(task);

    const emitNodeUnreachableRecovery = async ({
      decisionPath,
      newColumn,
      leaseEpoch,
      recoveryReason,
      handoffPolicy,
      handoffAction,
      handoffReason,
    }: {
      decisionPath: "lease-parked-by-handoff-policy" | "lease-recovered-in-place" | "lease-recovered-to-todo";
      newColumn: string;
      leaseEpoch: number;
      recoveryReason: string;
      handoffPolicy: OwningNodeHandoffPolicy | undefined;
      handoffAction: string;
      handoffReason: string;
    }): Promise<void> => {
      if (!isUnreachableOwnerReason || !ownerNodeId) {
        return;
      }
      try {
        await auditor.database({
          type: "task:auto-recover-node-unreachable",
          target: taskId,
          metadata: {
            ownerNodeId,
            ownerNodeHealth,
            previousOwnerAgentId,
            previousColumn,
            newColumn,
            leaseEpoch,
            recoveryReason,
            handoffPolicy,
            handoffAction,
            handoffReason,
            decisionPath,
          },
        });
      } catch (error) {
        meshLeaseManagerLog.warn(
          `mesh-lease: failed to emit node-unreachable auto-recovery audit for taskId=${task.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };

    let handoffPolicy: OwningNodeHandoffPolicy | undefined;
    let handoffAction = "reassign-to-local";
    let handoffReason = "stale_lease";
    if (isUnreachableOwnerReason && task.checkoutNodeId && this.options.nodeHealthMonitor) {
      const currentOwnerNodeHealth = this.options.nodeHealthMonitor.getNodeHealth(task.checkoutNodeId);
      handoffPolicy = await this.options.getHandoffPolicy?.();
      const handoffDecision = decideOwningNodeHandoff({
        task,
        ownerNodeId: task.checkoutNodeId,
        ownerNodeHealth: currentOwnerNodeHealth,
        localNodeId,
        handoffPolicy,
      });
      handoffAction = handoffDecision.action;
      handoffReason = handoffDecision.reason;

      if (handoffDecision.action === "park") {
        await emitNodeUnreachableRecovery({
          decisionPath: "lease-parked-by-handoff-policy",
          newColumn: task.column,
          leaseEpoch: task.checkoutLeaseEpoch ?? 0,
          recoveryReason: "handoff-policy-park",
          handoffPolicy,
          handoffAction: handoffDecision.action,
          handoffReason: handoffDecision.reason,
        });
        meshLeaseManagerLog.log(`mesh-lease: handoff parked taskId=${task.id} reason=${handoffDecision.reason}`);
        await emitBoundedRunAudit(this.options.taskStore, {
            taskId: task.id,
            agentId: "mesh-lease-manager",
            runId: generateSyntheticRunId("mesh-lease", task.id),
            domain: "database",
            mutationType: "node:handoff:parked",
            target: task.id,
            metadata: {
              taskId: task.id,
              ownerNodeId,
              ownerNodeHealth:
                currentOwnerNodeHealth === "offline" ||
                currentOwnerNodeHealth === "error" ||
                currentOwnerNodeHealth === "online"
                  ? currentOwnerNodeHealth
                  : "unknown",
              localNodeId,
              handoffPolicy,
              decisionReason: handoffDecision.reason,
              source: "mesh-lease.recover",
              recoveryReason: reason,
            },
          }, { log: meshLeaseManagerLog });
        return false;
      }
    }

    // FN-4823/FN-4819 §2.5: without central claim store, retain local-only recovery behavior.
    const nextEpoch = (task.checkoutLeaseEpoch ?? 0) + 1;
    let centralResult: "released" | "already-healed" | "foreign-owner" | "unavailable" = "released";
    if (this.options.centralClaimStore && this.options.projectId) {
      centralResult = await this.releaseCentralClaim(task, `${reason} (${stale.reason ?? "stale"})`, nextEpoch);
      if (centralResult === "foreign-owner" || centralResult === "unavailable") {
        return false;
      }
    }

    /*
    FNXC:WorkflowLifecycleColumns 2026-07-27-23:20 (Phase B / U5):
    Resolved once here so the move below and the unreachable audit further down
    report the SAME column. Two independent resolutions could disagree.
    */
    const reboundColumn = await this.resolveReboundColumn(task.id);

    let leaseMove = { moved: false };
    try {
      leaseMove = await this.clearLocalLease(task, `${reason} (${stale.reason ?? "stale"})`, context, nextEpoch, reboundColumn);
    } catch (_error) {
      try {
        leaseMove = await this.clearLocalLease(task, `${reason} (${stale.reason ?? "stale"})`, context, nextEpoch, reboundColumn);
      } catch (retryError) {
        if (this.options.centralClaimStore && this.options.projectId) {
          await this.emitLeaseAudit(task, "task:auto-recover-lease-partial-write", {
            priorEpoch: task.checkoutLeaseEpoch ?? 0,
            nextEpoch,
            reason,
            error: retryError instanceof Error ? retryError.message : String(retryError),
          });
        }
        return false;
      }
    }

    if (this.options.centralClaimStore && this.options.projectId && centralResult === "released") {
      await this.emitLeaseAudit(task, "task:auto-recover-lease-released", {
        priorOwnerNodeId: task.checkoutNodeId ?? null,
        priorOwnerAgentId: task.checkedOutBy ?? null,
        priorEpoch: task.checkoutLeaseEpoch ?? 0,
        nextEpoch,
        reason,
        handoffAction,
        handoffReason,
      });
    }

    await emitBoundedRunAudit(this.options.taskStore, {
        taskId: task.id,
        agentId: "mesh-lease-manager",
        runId: generateSyntheticRunId("mesh-lease", task.id),
        domain: "database",
        mutationType: "node:lease:recovered",
        target: task.id,
        metadata: {
          taskId: task.id,
          ownerNodeId,
          ownerNodeHealth: normalizedOwnerNodeHealth,
          localNodeId,
          handoffPolicy,
          decisionReason: handoffReason,
          source: "mesh-lease.recover",
          epoch: nextEpoch,
          recoveryReason: `${reason} (${stale.reason ?? "stale"})`,
        },
      }, { log: meshLeaseManagerLog });

    if (isUnreachableOwnerReason) {
      await emitNodeUnreachableRecovery({
        /*
        FNXC:WorkflowLifecycleColumns 2026-07-27-23:20 (Phase B / U5):
        Both fields read the SAME resolution the move used, so the audit can no longer claim a landing
        column the card never reached. RUFU-1131 (2026-12-19) made the move itself fallible: the move
        authority may refuse the automatic rebound, in which case `clearLocalLease` reports
        `moved: false` and the audit must say so — `decisionPath` is `lease-recovered-in-place` and
        `newColumn` is the card's ORIGINAL lane (`task` is the pre-move snapshot), never the ready lane
        the card stayed in. `decisionPath` keeps its legacy `lease-recovered-to-todo` wording: it is
        a stable audit discriminator that existing queries and dashboards match on, and renaming it
        would break them to describe the same decision.
        */
        decisionPath: leaseMove.moved ? "lease-recovered-to-todo" : "lease-recovered-in-place",
        newColumn: leaseMove.moved ? reboundColumn : task.column,
        leaseEpoch: nextEpoch,
        recoveryReason: reason,
        handoffPolicy,
        handoffAction,
        handoffReason,
      });
    }
    return true;
  }
}
