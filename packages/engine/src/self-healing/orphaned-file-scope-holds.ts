import {
  columnsWithFlag,
  resolveWorkflowIrForTask,
  type Task,
  type TaskStore,
  type WorkflowIr,
  type WorkflowSelectionCache,
} from "@fusion/core";
import { createLogger } from "../logger.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { FILE_SCOPE_HOLD_REASON_PREFIX } from "../workflows/stranded-continuation-reclaim.js";

const log = createLogger("self-healing");

/** How many held rows one pass examines. The due-set read is bounded by its own `limit`. */
const HELD_ITEM_SCAN_LIMIT = 400;

/**
 * Marker key written at KEY level on the waiter's `sourceMetadata`.
 *
 * The release is once-per-(waiter, blocker) for the life of the card. Without a durable marker the pass
 * would re-release the same pair on every maintenance pass, because the condition that released it (a
 * terminal or missing blocker) never becomes false — an absorbing state needs an absorbing record, and a
 * time floor cannot supply one. `moves.ts` clears episode keys at the move seam, so a card that actually
 * moves lanes starts a fresh ledger.
 */
export const FILE_SCOPE_HOLD_RELEASE_MARKER_KEY = "fileScopeHoldOrphanRelease";

export type OrphanedFileScopeHoldCode =
  /** No task row answers to the blocker id the reason names. The wait can never be satisfied. */
  | "blocker-missing"
  /** The blocker row exists but is soft-deleted. Same conclusion, different evidence. */
  | "blocker-deleted"
  /** The blocker sits in a `complete`-trait column: it has landed or closed and delivers nothing further. */
  | "blocker-terminal"
  /** The blocker is itself waiting on another card's file scope or dependency, so the head cannot deliver. */
  | "blocker-itself-waiting"
  /** A human hold stands on the blocker. Withheld: releasing a waiter behind an operator stop is not ours to make. */
  | "blocker-operator-held"
  /** The blocker is alive and unblocked. This is a real wait and nothing here releases it. */
  | "blocker-progressing"
  /** The waiter is paused, human-held, deleted, or has a live checkout. Leave it alone. */
  | "waiter-not-releasable"
  /** This pass already released this (waiter, blocker) pair in an earlier episode. */
  | "marker-already-released"
  /** The held row carries a live lease: whoever holds it owns the transition. */
  | "lease-held"
  /** The reason string does not parse to a blocker id. Never guess an id. */
  | "reason-unreadable"
  /** The fenced transition lost the race or was refused. The row keeps its hold. */
  | "transition-failed";

export interface OrphanedFileScopeHoldOutcome {
  itemId: string;
  taskId: string;
  blockerTaskId: string | null;
  code: OrphanedFileScopeHoldCode;
  released: boolean;
}

/**
 * What a `file-scope:<blockerId>` hold on a planning-stage continuation ACTUALLY protects, and what it
 * accidentally costs.
 *
 * The hold is an ADMISSION convenience: it keeps a card whose files collide with another card's lease out
 * of the dispatch path. It is NOT the collision guard. The guard is re-enforced at acquisition
 * (`executor/file-scope-lease-dispatch-gate.ts`) and at merge, both of which re-read live leases and refuse
 * with the audited `task:overlap-acquisition-parked` row. So releasing a hold that can never be satisfied
 * cannot let two cards edit the same files: the next real refusal is loud, bounded, and already owns a
 * remediation lane.
 *
 * What the hold costs when nothing releases it is permanent invisibility. `releaseFileScopeWaitingContinuations`
 * (runtimes/in-process-runtime.ts) is EVENT-DRIVEN — it runs only with an explicit blocker release list, so a
 * blocker that never commits a release because it already LANDED, was DELETED, or is itself waiting leaves
 * its waiters `held` with no claimant at all.
 *
 * Measured 2026-11-26T15:40Z on production data (`project.workflow_work_items`, 213 `held` `task` rows whose
 * `blocked_reason` names a file-scope wait, `lease_owner` NULL, `retry_after` NULL on 212 of them, oldest hold
 * written 2026-09-23):
 *   - 186 waiters behind a blocker sitting in `todo`, 169 of those blockers themselves `overlapBlockedBy`;
 *   - 10 behind a blocker in `in-review`;
 *   - 9 behind a blocker ALREADY IN `done` (oldest card from 2026-09-23) — a finished card will never deliver;
 *   - 7 behind a blocker in `in-progress`, all 7 of those blockers themselves blocked;
 *   - 1 behind a soft-deleted blocker.
 * `docs/architecture.md` records the invariant this file enforces: *A file-scope hold whose blocker can no
 * longer deliver must resolve to a decision, never to a permanent park.*
 */
/*
FNXC:OrphanedFileScopeHold 2026-11-26-15:50 (RUFU-1232):
Sweep body, candidate classification, and the release. Registered in startup recovery and maintenance
batch 1 in `self-healing.ts`. Refusals are named dispositions, never silence, and both halves emit through
the FN-9175 bounded seam so a dead audit sink cannot change a release.
*/
export async function reconcileOrphanedFileScopeHolds(
  store: TaskStore,
  nowMs: () => number = Date.now,
): Promise<{ released: number; examined: number; outcomes: OrphanedFileScopeHoldOutcome[] }> {
  const empty = { released: 0, examined: 0, outcomes: [] as OrphanedFileScopeHoldOutcome[] };
  if (typeof store.listDueWorkflowWorkItems !== "function"
    || typeof store.transitionWorkflowWorkItem !== "function") return empty;

  const settings = await store.getSettings().catch(() => null);
  if (!settings || settings.globalPause || settings.enginePaused) return empty;

  const items = await store.listDueWorkflowWorkItems({
    kinds: ["task"],
    states: ["held"],
    limit: HELD_ITEM_SCAN_LIMIT,
  }).catch(() => []);

  const irCache = new Map<string, WorkflowIr>();
  const selectionCache: WorkflowSelectionCache = new Map();
  const outcomes: OrphanedFileScopeHoldOutcome[] = [];
  let released = 0;
  let examined = 0;

  for (const item of items ?? []) {
    const reason = item.blockedReason ?? "";
    if (!reason.startsWith(FILE_SCOPE_HOLD_REASON_PREFIX)) continue;
    examined++;

    const blockerTaskId = reason.slice(FILE_SCOPE_HOLD_REASON_PREFIX.length).trim();
    const taskId = item.taskId;
    if (!blockerTaskId) {
      outcomes.push(await withhold(store, item.id, taskId, null, "reason-unreadable"));
      continue;
    }
    if (item.leaseOwner !== null) {
      outcomes.push(await withhold(store, item.id, taskId, blockerTaskId, "lease-held"));
      continue;
    }

    const waiter = await store.getTask(taskId).catch(() => null);
    if (!waiter || waiter.deletedAt || waiter.paused === true || waiter.userPaused === true || waiter.checkedOutBy) {
      outcomes.push(await withhold(store, item.id, taskId, blockerTaskId, "waiter-not-releasable"));
      continue;
    }

    const marker = readReleaseMarker(waiter);
    if (marker[blockerTaskId]) {
      outcomes.push(await withhold(store, item.id, taskId, blockerTaskId, "marker-already-released"));
      continue;
    }

    const blocker = await store.getTask(blockerTaskId).catch(() => null);
    let code: OrphanedFileScopeHoldCode;
    if (!blocker) code = "blocker-missing";
    else if (blocker.deletedAt) code = "blocker-deleted";
    else if (blocker.paused === true || blocker.userPaused === true) code = "blocker-operator-held";
    else if (await blockerSitsInTerminalLane(store, blocker, irCache, selectionCache)) code = "blocker-terminal";
    else if ((blocker.overlapBlockedBy?.length ?? 0) > 0 || (blocker.blockedBy?.length ?? 0) > 0) code = "blocker-itself-waiting";
    else code = "blocker-progressing";

    if (code === "blocker-operator-held" || code === "blocker-progressing") {
      outcomes.push(await withhold(store, item.id, taskId, blockerTaskId, code));
      continue;
    }

    // Fenced exactly like the event-driven release: a drifted row is a lost race, never a forced clear.
    const transitioned = await store.transitionWorkflowWorkItem(item.id, "runnable", {
      expectedState: "held",
      expectedLeaseOwner: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      retryAfter: null,
      lastError: null,
      blockedReason: null,
    }).catch(() => null);
    if (!transitioned || transitioned.state !== "runnable" || transitioned.leaseOwner !== null) {
      outcomes.push(await withhold(store, item.id, taskId, blockerTaskId, "transition-failed"));
      continue;
    }

    // The marker is written AFTER the release: a refused transition must stay re-attemptable.
    await store.updateTask(taskId, {
      sourceMetadataPatch: {
        [FILE_SCOPE_HOLD_RELEASE_MARKER_KEY]: {
          ...marker,
          [blockerTaskId]: {
            releasedAt: new Date(nowMs()).toISOString(),
            disposition: code,
            itemId: item.id,
          },
        },
      },
    }).catch(() => null);

    released++;
    outcomes.push({ itemId: item.id, taskId, blockerTaskId, code, released: true });
    await announce(store, taskId, item.id, blockerTaskId, code, "released");
    await narrateOnCard(store, taskId, blockerTaskId, code);
    log.log(`Released an unsatisfiable file-scope hold: ${taskId} waited on ${blockerTaskId} (${code})`);
  }

  return { released, examined, outcomes };
}

/*
FNXC:OrphanedFileScopeHold 2026-11-26-15:50 (RUFU-1232):
Terminal-lane membership is read from COLUMN TRAITS, never from a literal `"done"`, so a custom board whose
terminal column has another id is covered. An unresolvable workflow IR is NOT terminal: this function
returns false, the waiter keeps its hold, and the withheld row names `blocker-progressing`. Inventing an
all-clear over an unreadable vocabulary is the false-green shape this family already has twice.
*/
async function blockerSitsInTerminalLane(
  store: TaskStore,
  blocker: Task,
  irCache: Map<string, WorkflowIr>,
  selectionCache: WorkflowSelectionCache,
): Promise<boolean> {
  const ir = await resolveWorkflowIrForTask(store, blocker.id, irCache, selectionCache).catch(() => undefined);
  if (!ir) return false;
  return columnsWithFlag(ir, "complete").includes(blocker.column);
}

function readReleaseMarker(task: Task): Record<string, { releasedAt?: string; disposition?: string; itemId?: string }> {
  const raw = (task.sourceMetadata as Record<string, unknown> | undefined)?.[FILE_SCOPE_HOLD_RELEASE_MARKER_KEY];
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, { releasedAt?: string; disposition?: string; itemId?: string }>
    : {};
}

/** Withheld half: no transition, one deduped row, an honest named reason. */
async function withhold(
  store: TaskStore,
  itemId: string,
  taskId: string,
  blockerTaskId: string | null,
  code: OrphanedFileScopeHoldCode,
): Promise<OrphanedFileScopeHoldOutcome> {
  void emitBoundedRunAudit(store, {
    taskId,
    agentId: "self-healing",
    runId: `orphaned-file-scope-hold:${itemId}:${code}`,
    domain: "database",
    mutationType: "task:reconcile-orphaned-file-scope-hold-no-action",
    target: itemId,
    metadata: { taskId, itemId, blockerTaskId, code, outcome: "withheld" },
  });
  return { itemId, taskId, blockerTaskId, code, released: false };
}

/*
FNXC:OrphanedFileScopeHold 2026-11-26-15:50 (RUFU-1232):
Metadata is ids and fixed enums ONLY — { taskId, itemId, blockerTaskId, code, outcome }. The blocker's column
name, its commit sha, the reason sentence, file paths, and the blocker's error text stay on the card's History
line and the console. A decision made from prose is the defect this sweep removes, so the row must not be able
to carry prose at all.
*/
async function announce(
  store: TaskStore,
  taskId: string,
  itemId: string,
  blockerTaskId: string,
  code: OrphanedFileScopeHoldCode,
  outcome: "released",
): Promise<void> {
  void emitBoundedRunAudit(store, {
    taskId,
    agentId: "self-healing",
    runId: `orphaned-file-scope-hold:${itemId}:${code}`,
    domain: "database",
    mutationType: "task:reconcile-orphaned-file-scope-hold",
    target: itemId,
    metadata: { taskId, itemId, blockerTaskId, code, outcome },
  });
}

/*
FNXC:OrphanedFileScopeHold 2026-11-26-15:50 (RUFU-1232):
The card must explain itself. RUFU-351's half-invariant applies here: every release that is not written where
the operator reads is a bug. `logEntryOnce` is an OBJECT call with a window; `logEntry` is positional — the
two seams differ and mixing them is a silent no-op, so the fallback keeps the same shapes. The once-seam is
preferred because `logEntry` emits `task:updated` unconditionally.
*/
async function narrateOnCard(store: TaskStore, taskId: string, blockerTaskId: string, code: OrphanedFileScopeHoldCode): Promise<void> {
  const action = `Released a file-scope hold that could never be satisfied: the blocker ${blockerTaskId} is ${code}. Execution re-checks the collision at acquisition.`;
  const dedupeKey = `orphaned-file-scope-hold:${taskId}:${blockerTaskId}`;
  try {
    if (typeof store.logEntryOnce === "function") {
      await store.logEntryOnce(taskId, { action, dedupeKey, windowMs: 6 * 60 * 60 * 1000 });
      return;
    }
    await store.logEntry(taskId, action);
  } catch {
    // A card that cannot narrate is not a reason to leave the hold standing.
  }
}
