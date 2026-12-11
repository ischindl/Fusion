/*
FNXC:PlatformHandoff 2026-12-10-16:00 (RUFU-227):
The platform-defect creation path: when an agent in ANY project discovers a defect in Fusion
itself and the operator configured a platform project, the card is copied into that project
through the SINGLE RUFU-203 handoff machinery (`transferTaskToProject` — same idempotency claim,
same pointer vocabulary, same badge, same audit). The trigger is creation-time agent intent, NOT a
detection sweep: only the executing agent can tell a platform defect apart from its own task's
bug, and the operator explicitly declined an automatic defect-signature sweep.

The source card is NEVER auto-`done`, archived, or column-moved. `done` is a delivery claim and
`done` cards leave the board, which would destroy the return channel RUFU-203 exists to provide —
the answer to a filed platform defect must be able to come back to the discovering project. The
park is additive: `paused: true` + `pausedReason: "platform-handoff"` through the canonical
`pauseTask` seam, column and status untouched, and the `TransferredToBadge` keeps showing the
twin's live status on the parked card.

No privilege widening: the destination comes ONLY from the operator's global `platformProjectId`
setting — this service takes no project-id parameter from callers — and every unreachable case
refuses with a fixed code and never reports success for work that did not happen. The source
project identity is carried explicitly by the caller (RUFU-203 Step 7 lesson: an unscoped request
must never resolve the daemon's launch project as the source).
*/
import type { CentralCore } from "../central/central-core.js";
import type { Task } from "../types/task/task-core.js";
import type { TaskStore } from "../store.js";
import {
  TARGET_UNRESOLVABLE_REASON,
  emitHandoffFailureAudit,
  transferTaskToProject,
  withCentralRegistry,
  type HandoffFailureReason,
  type TaskTransferResponse,
} from "./task-transfer.js";

/**
 * The fixed pause reason stamped on a source card after a successful platform handoff. Pinned by
 * tests and rendered by the dashboard stall-reason surface; never a free-text reason.
 */
export const PLATFORM_HANDOFF_PAUSE_REASON = "platform-handoff";

/*
FNXC:PlatformHandoff 2026-12-10-16:00 (RUFU-227):
Capability contract for the target store. The service never boots a store itself (FN-7956: a
fresh Postgres-backed TaskStore inside a tool call is a hang class) — each composition root
installs ONE cached, in-flight-deduped resolver at process start, mirroring the ambient
registry + `__clear*ForTests()` precedent in session-identity-registry.ts. A lane without an
installed resolver refuses with `platform-handoff-unsupported-lane` instead of booting.
*/
export interface PlatformTargetResolver {
  /**
   * Resolve a locally registered project id to its TaskStore. `null` means the store could not
   * be opened (registry membership was already checked upstream, so null is a boot/transport
   * failure, never a silent miss). Implementations must cache and dedupe per project id.
   */
  resolveTargetStore(projectId: string): Promise<TaskStore | null>;
}

const RESOLVER_KEY = "__FUSION_PLATFORM_HANDOFF_RESOLVER_V1__";

function getResolverHolder(): Record<string, unknown> {
  return globalThis as Record<string, unknown>;
}

/** Install the process-composition-root resolver. Pass `null` to uninstall. */
export function installPlatformTargetResolver(resolver: PlatformTargetResolver | null): void {
  const holder = getResolverHolder();
  if (resolver === null) {
    delete holder[RESOLVER_KEY];
    return;
  }
  holder[RESOLVER_KEY] = resolver;
}

/** Read the installed resolver, or null when this composition root never installed one. */
export function getPlatformTargetResolver(): PlatformTargetResolver | null {
  const candidate = getResolverHolder()[RESOLVER_KEY];
  return typeof candidate === "object" && candidate !== null
    ? (candidate as PlatformTargetResolver)
    : null;
}

/** Test-only: clear the installed resolver (isolated vitest workers share globalThis). */
export function __clearPlatformTargetResolverForTests(): void {
  delete getResolverHolder()[RESOLVER_KEY];
}

export interface PlatformHandoffRequest {
  /** The SOURCE project's store. Never resolved from the daemon's launch project. */
  sourceStore: TaskStore;
  /** The SOURCE project identity, carried explicitly by the caller (RUFU-203 Step 7 lesson). */
  sourceProjectId: string;
  sourceProjectName: string;
  /** The freshly created source card. The copy reads it; the copy never re-reads it from disk. */
  sourceTask: Task;
  /** Caller lane's audit attribution — the agentId on every run-audit row this path writes. */
  auditAgentId: string;
  /** Optional shared CentralCore; when absent the service scopes its own for the registry read. */
  centralCore?: CentralCore;
  warn?: (message: string) => void;
}

/**
 * Discriminated result. `completed` means the target card exists; `sourceParked:false` carries a
 * named `parkError` — copy-succeeded-plus-named-failure, never plain success. Every other exit is
 * a refusal with a fixed code and NEVER a success result for work that did not happen.
 */
export type PlatformHandoffResult =
  | { status: "completed"; response: TaskTransferResponse; sourceParked: boolean; parkError?: string }
  | { status: "refused"; refusalCode: HandoffFailureReason; refusalDetail?: string };

/**
 * Executes the platform-defect handoff. Order of operations is the security boundary: setting
 * read → same-project check → LOCAL registry check (refusal BEFORE any store resolution) →
 * installed resolver → the single `transferTaskToProject` copy → additive park.
 *
 * The unconfigured refusal writes no audit row: there is no target id to attribute and no
 * cross-project attempt was made, so an ids-only row could not name one. Every other refusal
 * carries the fixed code on the shared handoff failure event with the caller's attribution.
 */
export async function handOffTaskToPlatformProject(
  request: PlatformHandoffRequest,
): Promise<PlatformHandoffResult> {
  const { sourceStore, sourceProjectId, sourceProjectName, sourceTask, auditAgentId } = request;

  // 1. The operator's global setting is the ONLY destination source. Empty = today's behaviour.
  const settings = await sourceStore.getGlobalSettingsStore().getSettings();
  const platformProjectId = settings.platformProjectId?.trim();
  if (!platformProjectId) {
    return { status: "refused", refusalCode: "platform-handoff-unconfigured" };
  }

  const ids = {
    sourceProjectId,
    sourceTaskId: sourceTask.id,
    targetProjectId: platformProjectId,
  };
  const refuse = (
    refusalCode: HandoffFailureReason,
    auditExtra: Record<string, unknown> = {},
    refusalDetail?: string,
  ): PlatformHandoffResult => {
    emitHandoffFailureAudit(sourceStore, ids, refusalCode, auditExtra, auditAgentId);
    return { status: "refused", refusalCode, ...(refusalDetail ? { refusalDetail } : {}) };
  };

  // 2. Copying a card into the project that already owns it is a no-op dressed as success.
  if (platformProjectId === sourceProjectId) {
    return refuse("platform-handoff-same-project");
  }

  // 3. Registry-first: the LOCAL project registry is checked BEFORE any store resolution, so an
  //    unregistered or cross-node target refuses with the pinned reason and zero store boots.
  let targetProject: { id: string; name: string } | undefined;
  try {
    await withCentralRegistry({ centralCore: request.centralCore }, async (central) => {
      const projects = await central.listProjects();
      targetProject = projects.find((project) => project.id === platformProjectId);
    });
  } catch (err) {
    return refuse(TARGET_UNRESOLVABLE_REASON, {
      errorName: err instanceof Error ? err.name : "unknown",
    }, "platform project registry read failed");
  }
  if (!targetProject) {
    return refuse(TARGET_UNRESOLVABLE_REASON);
  }

  // 4. Capability gate: a lane without the installed resolver refuses instead of booting one.
  const resolver = getPlatformTargetResolver();
  if (!resolver) {
    return refuse("platform-handoff-unsupported-lane");
  }
  let targetStore: TaskStore | null = null;
  try {
    targetStore = await resolver.resolveTargetStore(targetProject.id);
  } catch (err) {
    targetStore = null;
    return refuse(TARGET_UNRESOLVABLE_REASON, {
      errorName: err instanceof Error ? err.name : "unknown",
    }, "platform target store resolution failed");
  }
  if (!targetStore) {
    return refuse(TARGET_UNRESOLVABLE_REASON, {}, "platform target store unavailable");
  }

  // 5. The SINGLE copy path — RUFU-203 machinery, keep-transferred disposition, caller's
  //    attribution. A copy failure is already audited (store-write-failed) by the transfer
  //    itself; this service converts the throw into a refusal without double-auditing.
  let response: TaskTransferResponse;
  try {
    response = await transferTaskToProject(
      {
        sourceStore,
        targetStore,
        sourceProjectId,
        sourceProjectName,
        targetProjectId: targetProject.id,
        targetProjectName: targetProject.name,
        warn: request.warn ?? (() => {}),
        auditAgentId,
      },
      sourceTask,
      { disposition: "keep-transferred" },
    );
  } catch (err) {
    return {
      status: "refused",
      refusalCode: "store-write-failed",
      refusalDetail: err instanceof Error ? err.message : String(err),
    };
  }

  // 6. The additive park. Never a column move, never a status write, never `done`: the card
  //    stays live so the return channel survives and the badge can keep tracking the twin.
  try {
    await sourceStore.pauseTask(sourceTask.id, true, undefined, {
      pausedByAgentId: auditAgentId,
      pausedReason: PLATFORM_HANDOFF_PAUSE_REASON,
    });
  } catch (err) {
    const parkError = err instanceof Error ? err.message : String(err);
    emitHandoffFailureAudit(
      sourceStore,
      { ...ids, targetTaskId: response.targetTaskId },
      "platform-handoff-park-failed",
      { errorName: err instanceof Error ? err.name : "unknown" },
      auditAgentId,
    );
    return { status: "completed", response, sourceParked: false, parkError };
  }

  return { status: "completed", response, sourceParked: true };
}