/*
FNXC:SlaveLaneScope 2026-12-10-01:30 (RUFU-1412):
Master/slave topology ("1 master a ostatny slaves", operator directive 2026-12-09). The
scheduler's WIP reservation is already slave-scoped (FNXC:SlaveScopedDispatch,
packages/engine/src/scheduler.ts isSlaveMode), but measured 2026-12-10 on the shared database
the slave engine STILL competed with the central for unrouted cards through three other lanes
that bypass the scheduler entirely:
  - triage planning discovery ("Specifying RUFU-<unrouted>" + planning claims on every poll),
  - ReviewDispatchSweep (dispatching review attempts for an unrouted in-review card),
  - the executor's unpause-resume recovery (resuming execution of an unrouted in-progress card).
This module is the single ownership predicate for those lanes. A process with a slave context
(its own registry row resolves to type="remote") acts ONLY on tasks explicitly routed to itself
(task.nodeId === ownNodeId); a master or unresolved process keeps full-board access, so every
pre-existing behavior is preserved exactly where it was already correct.

The context is process-scoped module state, installed exactly once by InProcessRuntime.start()
after the registry identity resolves. It is read at CALL time, not at construction time, so the
lanes may be constructed before the resolution without ordering hazards. Tests reset it through
setSlaveTaskScope(undefined).
*/

let slaveScope: { ownNodeId: string } | undefined;

/**
 * Install or clear this process's slave task scope.
 * `ownNodeId` installs the scope (a slave acts only on tasks routed to that node id);
 * `undefined` clears it (master, or an identity that could not be resolved - fail-open to the
 * pre-existing full-board behavior, never a guess at another node's rows).
 */
export function setSlaveTaskScope(ownNodeId: string | undefined): void {
  slaveScope = ownNodeId ? { ownNodeId } : undefined;
}

/**
 * May this process act on `task`?
 * Master (no slave context): always true. Slave: true only for a task explicitly routed to its
 * own node id. An unrouted task (nodeId null/empty) is NOT the slave's - that is the whole point.
 */
export function isTaskRoutedToThisNode(task: { nodeId?: string | null }): boolean {
  if (!slaveScope) return true;
  return (
    typeof task.nodeId === "string" &&
    task.nodeId.length > 0 &&
    task.nodeId === slaveScope.ownNodeId
  );
}

/** Test seam: the installed slave scope, or undefined for a master. */
export function getSlaveTaskScope(): { ownNodeId: string } | undefined {
  return slaveScope;
}

/*
FNXC:SlaveLaneScope 2026-12-13-10:15 (RUFU-1452):
Why the merge lane's rule is STRONGER than `isTaskRoutedToThisNode`: a slave's per-card routing
proves nothing about checkout safety. The integration checkout a merge advances belongs to the
project OWNER, and a slave's main can be stale or divergent (measured 2026-12-12: RUFU-1392 was
pinned to workhorse-01 itself — exactly the card shape that must defer, so even `nodeId === OWN`
returns false here). A positively-known slave therefore defers ALL merges to the owner; the
scheduler's fail-safe doctrine (unresolved identity behaves as master) is preserved for IDENTITY
resolution — no scope installed means master means merging proceeds — but deferral is preferred
once a slave identity is positively known.
*/

/**
 * May this process land a merge locally? Master (no slave context): always true (pre-existing
 * fail-open preserved). Slave: always false — the merge lane defers every card, including cards
 * routed to the slave itself, because only the project owner's integration checkout is safe to
 * advance. Consumers must import THIS predicate; re-typed node-id comparisons are drift.
 */
export function canMergeLocallyOnThisNode(): boolean {
  return !slaveScope;
}
