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
