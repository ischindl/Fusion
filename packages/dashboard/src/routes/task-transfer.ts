/*
FNXC:PlatformHandoff 2026-12-10-15:35 (RUFU-227):
The cross-project handoff core moved to `packages/core/src/handoff/task-transfer.ts` so every
lane that registers a task-creation tool (engine factory, planner, pi extension) can reach the
single copy implementation — `@fusion/engine` does not depend on dashboard, and core is the only
shared home. This file is now a re-export shim: every previously-public name from `main` is
re-exported unchanged, so no consumer import path breaks and no type export is orphaned.
The audit `agentId` attribution is now a parameter defaulting to `"dashboard-api"`, keeping the
GUI transfer lane's run-audit rows byte-identical after the relocation.
*/
export {
  CROSS_NODE_REFUSAL,
  HANDOFF_AUDIT_EVENT,
  HANDOFF_AUDIT_FAILED_EVENT,
  TARGET_UNRESOLVABLE_REASON,
  DEFAULT_HANDOFF_AUDIT_AGENT_ID,
  isTaskTransferDisposition,
  handoffProposalClaimId,
  parseTransferredTo,
  parseHandoffFrom,
  withCentralRegistry,
  emitHandoffAudit,
  emitHandoffFailureAudit,
  buildTransferredDescription,
  transferTaskToProject,
  resolveHandoffStatuses,
} from "@fusion/core";
export type {
  HandoffFailureReason,
  TaskTransferDisposition,
  TaskTransferResponse,
  TaskHandoffStatusEntry,
  TaskTransferDeps,
  HandoffStatusContext,
} from "@fusion/core";