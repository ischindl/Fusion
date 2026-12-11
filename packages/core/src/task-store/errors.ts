/**
 * TaskStore error classes and self-defeating-dependency / dependency-cycle detectors.
 *
 * FNXC:TaskStoreDecompose 2026-06-24-00:00:
 * Extracted from the monolithic packages/core/src/store.ts (U5 decomposition).
 * Pure behavior-invariant move: the class/function bodies are byte-identical to
 * their pre-extraction form. store.ts re-imports and re-exports every symbol so
 * callers that import from "../store.js" or "@fusion/core" are unaffected.
 */
import type { Column, ColumnId } from "../types.js";
import { createTaskIdProseRegExp, isTaskIdToken } from "../tasks/task-id-token.js";
import type { TransitionRejection } from "../tasks/transition-types.js";

export class TaskHasDependentsError extends Error {
  readonly taskId: string;
  readonly dependentIds: string[];

  constructor(taskId: string, dependentIds: string[]) {
    super(
      `Cannot delete task ${taskId}: still referenced as a dependency by ${dependentIds.join(", ")}. ` +
        /*
        FNXC:TaskDeletion 2026-12-10-22:00 (RUFU-866):
        The remedy sentence must name a surface that EXISTS. It used to say "Rewrite or remove
        these dependencies before deleting", which no CLI flag could do; now it names the command
        that forwards the store option and the programmatic option itself. The FIRST sentence is
        frozen byte-identical: CLI and dashboard fixtures match it.
        */
        `Run \`fn task delete ${taskId} --force\` to remove these dependency edges (this replans the dependents), ` +
        `or pass { removeDependencyReferences: true } programmatically.`,
    );
    this.name = "TaskHasDependentsError";
    this.taskId = taskId;
    this.dependentIds = dependentIds;
  }
}
export class TaskSelfDeleteError extends Error {
  readonly taskId: string;
  readonly code = "TASK_SELF_DELETE";

  constructor(taskId: string) {
    super(`Task ${taskId} cannot delete itself`);
    this.name = "TaskSelfDeleteError";
    this.taskId = taskId;
  }
}

/**
 * FNXC:TaskLookup404 2026-07-26-11:20:
 * Requirement: a task-detail read for a task that does not exist must surface as
 * HTTP 404, never 500 — clients (dashboard task detail, polling widgets, CLI)
 * must be able to distinguish "this task is gone" from "the server is broken".
 *
 * `getTaskImpl` previously signalled the miss with a bare `new Error(...)`, so
 * the only thing routes could match on was an errno `code === "ENOENT"` — a
 * leftover from the file-backed storage era. In Postgres/backend mode nothing on
 * the read path sets an errno code, so EVERY missing/unknown/soft-deleted/
 * wrong-project task read returned 500 (reported repro:
 * `GET /api/tasks/FN-8610/runtime-fallback`).
 *
 * `message` is deliberately byte-identical to the legacy string
 * (`Task ${taskId} not found`) because existing code paths and tests match on
 * it; the typed class is the new primary signal, the message is back-compat.
 */
export class TaskNotFoundError extends Error {
  readonly code = "TASK_NOT_FOUND" as const;
  readonly taskId: string;

  constructor(taskId: string) {
    super(`Task ${taskId} not found`);
    this.name = "TaskNotFoundError";
    this.taskId = taskId;
  }
}

/**
 * FNXC:TaskLookup404 2026-07-26-11:20:
 * Type guard used by API boundaries to map a task miss to 404. Structural (name
 * + code) rather than `instanceof`-only so the check survives a duplicated
 * `@fusion/core` module instance (bundled CLI vs workspace dist) and errors that
 * crossed a serialization boundary.
 */
export function isTaskNotFoundError(error: unknown): error is TaskNotFoundError {
  if (error instanceof TaskNotFoundError) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return candidate.name === "TaskNotFoundError" || candidate.code === "TASK_NOT_FOUND";
}

export class TaskDeletedError extends Error {
  constructor(
    public readonly taskId: string,
    public readonly deletedAt: string,
  ) {
    super(`Task ${taskId} is soft-deleted (deletedAt=${deletedAt}) and cannot be read or mutated`);
    this.name = "TaskDeletedError";
  }
}

export class TombstonedTaskResurrectionError extends Error {
  constructor(
    public readonly taskId: string,
    public readonly deletedAt: string,
    public readonly allowResurrection: boolean,
  ) {
    super(
      `Task ${taskId} is soft-deleted (deletedAt=${deletedAt}) and cannot be recreated without forceResurrect: true. `
      + `Operator unlock: allowResurrection=${allowResurrection}`,
    );
    this.name = "TombstonedTaskResurrectionError";
  }
}

/*
FNXC:TombstonePurgeAudit 2026-09-23-21:28:
Raised when the resurrection purge cannot write its mandatory audit row. The purge is
audit-and-delete in one transaction, so this error means the transaction rolled back: the tombstone
is intact and its id stays reserved. Callers (createTask/duplicateTask/refineTask) must treat it as
"the id is still taken", not as "the row was removed".
*/
export class TombstonePurgeUnauditedError extends Error {
  constructor(public readonly taskId: string, options?: ErrorOptions) {
    super(`Tombstone purge for ${taskId} refused: its audit row could not be written.`, options);
    this.name = "TombstonePurgeUnauditedError";
  }
}

export class TaskHasLineageChildrenError extends Error {
  readonly taskId: string;
  readonly childIds: string[];

  constructor(taskId: string, childIds: string[]) {
    super(
      `Cannot delete task ${taskId}: still referenced as a lineage parent by ${childIds.join(", ")}. ` +
        /*
        FNXC:TaskDeletion 2026-12-10-22:00 (RUFU-866):
        Same contract as TaskHasDependentsError: the second sentence names the CLI command that
        now works and the programmatic option; the first sentence stays byte-identical because
        CLI and dashboard fixtures match it, and the class name / id fields drive the HTTP 409
        mapping (classification is on err.name).
        */
        `Run \`fn task delete ${taskId} --force\` to unlink these children (this also clears their stored ` +
        `plan-approval evidence), or pass { removeLineageReferences: true } programmatically.`,
    );
    this.name = "TaskHasLineageChildrenError";
    this.taskId = taskId;
    this.childIds = childIds;
  }
}

export class InvalidFileScopeError extends Error {
  readonly taskId: string;
  readonly invalidEntries: string[];

  constructor(taskId: string, invalidEntries: string[]) {
    super(
      `Invalid File Scope entries in PROMPT.md for ${taskId}: ${invalidEntries.join(", ")}. ` +
        "File Scope must contain repo-relative file paths or globs (e.g. `packages/core/src/store.ts`, `packages/engine/src/**/*.ts`), not git refs or identifiers.",
    );
    this.name = "InvalidFileScopeError";
    this.taskId = taskId;
    this.invalidEntries = invalidEntries;
  }
}

export const SELF_DEFEATING_OPERATION_VERBS = [
  "finalize", // Terminalize target task state
  "diagnose", // Investigate/diagnose target task failure
  "dispose", // Dispose terminal artifacts/state for target task
  "unblock", // Remove blockers on target task
  "manual recovery", // Explicit manual recovery operation
  "recover", // Recover target task from failed/stuck state
  "recovery", // Recovery operation on target task
  "resolve", // Resolve target task conflict/failure
  "archive", // Archive target task
  "reclaim", // Reclaim target task ownership/artifacts
  "clean", // Clean target task residual state
  "cleanup", // Cleanup operation on target task
  "fix", // Fix target task issue
] as const satisfies ReadonlyArray<string>;

export class SelfDefeatingDependencyError extends Error {
  readonly code = "SELF_DEFEATING_DEPENDENCY" as const;

  constructor(
    readonly taskTitle: string,
    readonly matchedVerb: string,
    readonly operandTaskId: string,
  ) {
    super(`Task "${taskTitle}" operates on ${operandTaskId} (matched verb: "${matchedVerb}") and cannot also depend on it. A task whose job is to mutate another task into a terminal state must not be blocked by that task.`);
    this.name = "SelfDefeatingDependencyError";
  }
}

/** The minimum live-work-item shape the immovable-carrier classifier reads. Extra columns are ignored. */
export interface CarrierWorkItemShape {
  state: string;
  retryAfter?: string | number | null;
  leaseOwner?: string | null;
  blockedReason?: string | null;
}

/*
FNXC:DependencyAdmission 2026-11-26-16:05 (RUFU-1232):
An edge onto a card that cannot itself run is not a wait, it is an INHERITED DEADLOCK.

Measured 2026-11-26T15:40Z in this project's own board: 216 live `task` work items sit `held`, 212 of them
with `retry_after` NULL and `lease_owner` NULL — parked with no scheduled wake and no owner, the oldest
authored 2026-09-10. A card filed against one of those is born blocked and is indistinguishable in the
lane from work that will eventually run, which is how a board accumulates 264 cards older than 14 days.

This fired on its own author: the card that exists to release orphaned file-scope holds was itself first
filed with `dependencies: [RUFU-1043, RUFU-1035]`, both of which are `held` `plan-review` continuations. The
edge had to be cleared by hand after the fact.

The rule is deliberately narrower than "the blocker looks stuck": a held item that carries a future
`retry_after` WILL be re-polled, and a held item with a live `leaseOwner` HAS an owner. Only a card whose
EVERY live task continuation is held with no scheduled wake and no lease owner refuses, so one runnable or
running row releases the whole carrier. Detection never runs on a guess about lane names or task status.
*/
export interface ImmovableCarrier {
  taskId: string;
  blockedReason: string | null;
}

/**
 * Pure classifier over already-fetched live work items, so the admission decision is testable without a
 * database and cannot drift from a prompt. Returns the carriers that refuse, in the order given.
 */
export function findImmovableCarrierDependencies(
  itemsByTaskId: Iterable<readonly [string, readonly CarrierWorkItemShape[] | undefined]>,
): ImmovableCarrier[] {
  const carriers: ImmovableCarrier[] = [];
  for (const [taskId, items] of itemsByTaskId) {
    if (!items || items.length === 0) continue;
    const everyRowParked = items.every((item) => (
      item.state === "held"
      && (item.retryAfter === null || item.retryAfter === undefined)
      && (item.leaseOwner === null || item.leaseOwner === undefined)
    ));
    if (everyRowParked) {
      carriers.push({ taskId, blockedReason: items[0]?.blockedReason ?? null });
    }
  }
  return carriers;
}

/*
FNXC:DependencyAdmission 2026-11-26-16:05 (RUFU-1232):
The refusal names its own remedy, because the creator is the recovery owner and a refusal without a door is
how a card gets created anyway and then dies blocked.
*/
export class ImmovableCarrierDependencyError extends Error {
  readonly code = "IMMOVABLE_CARRIER_DEPENDENCY" as const;

  constructor(readonly taskTitle: string, readonly carriers: readonly ImmovableCarrier[]) {
    const named = carriers.map((carrier) => carrier.blockedReason
      ? `${carrier.taskId} (held on ${carrier.blockedReason})`
      : `${carrier.taskId} (held with no scheduled wake)`).join(", ");
    super(`Task "${taskTitle}" cannot depend on ${named}: every live continuation of that card is held with no scheduled wake and no lease owner, so the prerequisite will not move on its own and this card inherits the deadlock. Either create the card WITHOUT that dependency, or file the un-stucking work as its own card and depend on that instead.`);
    this.name = "ImmovableCarrierDependencyError";
  }
}

/*
FNXC:TaskExecutionTaskCreation 2026-08-21-23:16:
FN-125 prevents a task from blocking on work it spawned, independent of which
API writes the dependency edge. This store invariant protects legacy and host paths.
*/
export class SelfSpawnedDependencyError extends Error {
  readonly code = "SELF_SPAWNED_DEPENDENCY" as const;
  constructor(readonly taskId: string, readonly dependencyId: string) {
    super(`Task ${taskId} cannot depend on self-spawned task ${dependencyId}`);
    this.name = "SelfSpawnedDependencyError";
  }
}

export function detectSelfSpawnedDependency(
  taskId: string,
  candidates: ReadonlyArray<{ id: string; sourceParentTaskId?: string }>,
): { dependencyId: string } | null {
  const match = candidates.find((candidate) => candidate.sourceParentTaskId === taskId);
  return match ? { dependencyId: match.id } : null;
}

/*
FNXC:DependencyIntegrity 2026-11-18-05:59 (RUFU-730):
This predicate is a REFUSAL gate, not an observation: `createTask` (`task-creation.ts`) and a dependency
mutation (`update-task-deps.ts`) throw `SelfDefeatingDependencyError` from it, and
`reconcileSelfDefeatingDependencies` (engine self-healing) silently DROPS the operand edge from a `triage`/
`todo` card on it. Its three id-grammar literals used to be hardcoded to `FN-\d+`, so on any other
`settings.taskPrefix` a card titled `Finalize RUFU-517: mark steps done` created with
`dependencies: ["RUFU-517"]` was accepted, blocked nothing, and was invisible to the reconcile - a card
whose own job is to terminalize its own blocker, parked forever behind it. All three literals now compose
the shared dictionary in `packages/core/src/tasks/task-id-token.ts`; changing one of the three without the
other two leaves the guard dead, which is why they move as a set.

Widening a refusal gate is only ever safe in one direction: it can over-refuse, never under-refuse, and an
over-refusal is a message an operator reads and re-issues. Two things therefore did NOT change here.
`SELF_DEFEATING_OPERATION_VERBS` below is a CLOSED vocabulary and this card touches no verb - whether
`delete`, `remove`, or `terminate` belong in it is a separate refusal-policy decision. And the
one-id-in-the-title rule (`titleIdTokens.length !== 1`) is untouched: a title naming two cards is ambiguous
input, not a self-defeating one. Note the generalization also tightens one case, deliberately: a hyphenated
compound like `FN-123-456` no longer yields the phantom operand `FN-123`, per the prose-boundary rule.
*/
export function detectSelfDefeatingDependency(
  title: string | undefined,
  dependencies: readonly string[],
): { matchedVerb: string; operandTaskId: string } | null {
  const trimmedTitle = title?.trim();
  if (!trimmedTitle) return null;

  const normalizedDeps = new Set(
    dependencies
      .map((dep) => dep.trim().toUpperCase())
      .filter((dep) => isTaskIdToken(dep)),
  );
  if (normalizedDeps.size === 0) return null;

  const titleIdTokens = [...trimmedTitle.matchAll(createTaskIdProseRegExp(true))];
  if (titleIdTokens.length !== 1) return null;
  const operandTaskId = titleIdTokens[0][1]!.toUpperCase();

  let matchedVerb: string | null = null;
  for (const verb of SELF_DEFEATING_OPERATION_VERBS) {
    if (verb === "manual recovery") {
      if (/\bmanual\s+recovery\b/i.test(trimmedTitle)) {
        matchedVerb = verb;
        break;
      }
      continue;
    }

    const escapedVerb = verb.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escapedVerb}\\b`, "i").test(trimmedTitle)) {
      matchedVerb = verb;
      break;
    }
  }

  if (!matchedVerb) return null;
  if (!normalizedDeps.has(operandTaskId.toUpperCase())) return null;

  return {
    matchedVerb,
    operandTaskId,
  };
}

export class DependencyCycleError extends Error {
  readonly code = "DEPENDENCY_CYCLE" as const;

  constructor(
    readonly taskId: string,
    readonly cyclePath: readonly string[],
  ) {
    super(`Dependency cycle detected for ${taskId}: ${cyclePath.join(" → ")}`);
    this.name = "DependencyCycleError";
  }
}

export function detectDependencyCycle(
  candidateTaskId: string,
  candidateDependencies: readonly string[],
  lookupDependencies: (taskId: string) => readonly string[] | undefined,
): string[] | null {
  const visited = new Set<string>();

  for (const dep of candidateDependencies) {
    if (dep === candidateTaskId) {
      return [candidateTaskId, candidateTaskId];
    }

    const initialDeps = lookupDependencies(dep);
    if (!initialDeps) continue;

    const stack: Array<{ taskId: string; deps: readonly string[]; index: number }> = [
      { taskId: dep, deps: initialDeps, index: 0 },
    ];
    const path = [candidateTaskId, dep];

    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      if (top.index >= top.deps.length) {
        stack.pop();
        path.pop();
        continue;
      }

      const next = top.deps[top.index++]!;
      if (next === candidateTaskId) {
        return [...path, candidateTaskId];
      }

      if (visited.has(next)) {
        continue;
      }

      const nextDeps = lookupDependencies(next);
      if (!nextDeps) {
        visited.add(next);
        continue;
      }

      visited.add(next);
      stack.push({ taskId: next, deps: nextDeps, index: 0 });
      path.push(next);
    }
  }

  return null;
}

export class MergeQueueTaskNotFoundError extends Error {
  constructor(public readonly taskId: string) {
    super(`Cannot enqueue merge queue entry for missing task ${taskId}`);
    this.name = "MergeQueueTaskNotFoundError";
  }
}

export class MergeQueueInvalidColumnError extends Error {
  constructor(
    public readonly taskId: string,
    public readonly column: Column,
  ) {
    super(`Cannot enqueue merge queue entry for task ${taskId} in column ${column}; only in-review is allowed`);
    this.name = "MergeQueueInvalidColumnError";
  }
}

export class MergeQueueLeaseOwnershipError extends Error {
  constructor(
    public readonly taskId: string,
    public readonly workerId: string,
    public readonly currentOwner: string | null,
  ) {
    super(
      currentOwner
        ? `Worker ${workerId} does not own merge queue lease for ${taskId}; current owner is ${currentOwner}`
        : `Worker ${workerId} cannot release merge queue lease for ${taskId}; the entry is not currently leased`,
    );
    this.name = "MergeQueueLeaseOwnershipError";
  }
}

export class InvalidMergeQueueLeaseDurationError extends Error {
  constructor(public readonly leaseDurationMs: number) {
    super(`merge queue leaseDurationMs must be > 0 (received ${leaseDurationMs})`);
    this.name = "InvalidMergeQueueLeaseDurationError";
  }
}

export class HandoffInvariantViolationError extends Error {
  constructor(
    public readonly taskId: string,
    public readonly fromColumn: ColumnId,
    message: string,
  ) {
    super(message);
    this.name = "HandoffInvariantViolationError";
  }
}

/**
 * Thrown by the flag-ON (`workflowColumns`) `moveTaskInternal` path when a move
 * is rejected, carrying the typed {@link TransitionRejection} (KTD-3/R13). The
 * existing callers of `moveTask` catch thrown `Error`s (e.g. the dashboard move
 * route inspects `err.message`), so the rejection rides on an `Error` subclass
 * — `.message` reproduces the legacy human-readable string so flag-ON callers
 * that only read the message keep working, while `.rejection` exposes the
 * machine-stable code/messageKey/retryable for surfaces that want it.
 *
 * The FLAG-OFF path still throws the bare legacy `Error` strings unchanged
 * (zero behavior change while the flag is off — proven by the characterization
 * suite).
 */
export class TransitionRejectionError extends Error {
  readonly rejection: TransitionRejection;
  constructor(rejection: TransitionRejection, message: string) {
    super(message);
    this.name = "TransitionRejectionError";
    this.rejection = rejection;
  }
}
