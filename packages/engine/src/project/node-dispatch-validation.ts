/*
FNXC:RemoteDispatchWire 2026-12-08-09:47:
RUFU-1328 acceptance clause 4 — one executor per routed task. A task whose effective node is a
REMOTE node that is not this engine may only be dispatched by the node that owns it. This engine
must refuse the dispatch with a named reason instead of racing the owner's executor for the same
card. The refusal is a scheduler-side gate verdict (gate "node-routing"): it writes no status,
moves no column, and the owning node's own engine still dispatches and claims the card through its
own validateNodeDispatch, where the target identity matches and the verdict stays allowed.

The composition order is the contract: the pre-existing project path-mapping check runs FIRST and
keeps its old code and reason verbatim, so an unmapped node is still refused as
"missing-project-mapping" and never as an ownership refusal. The ownership leg only fires when the
mapping is present. Fail-open rules: an unresolvable target node, a local-type target, or an
unresolvable local identity all keep the mapping-only verdict — a refusal requires a KNOWN remote
mismatch, never an unreadable registry.
*/
export type NodeDispatchValidationResult =
  | { allowed: true }
  | { allowed: false; code: "missing-project-mapping" | "remote-node-owned-elsewhere"; reason: string };

export function validateProjectNodeMapping(params: {
  nodeId: string;
  mappedPath: string | undefined;
}): NodeDispatchValidationResult {
  const { nodeId, mappedPath } = params;
  if (typeof mappedPath !== "string" || mappedPath.trim().length === 0) {
    return {
      allowed: false,
      code: "missing-project-mapping",
      reason: `Execution blocked: project has no path mapping for node ${nodeId}`,
    };
  }

  return { allowed: true };
}

/**
 * Composed node-dispatch verdict for one routed candidate.
 *
 * `mappedPath` is the project's path mapping for the node (undefined when none exists),
 * `targetNode` is the registry entry for the routed node (undefined when the node cannot be
 * resolved), and `localNodeId` is this engine's own node identity (undefined when it cannot be
 * resolved at all).
 */
export function decideNodeDispatch(params: {
  nodeId: string;
  mappedPath: string | undefined;
  targetNode: { id: string; type: "local" | "remote" } | undefined;
  localNodeId: string | undefined;
}): NodeDispatchValidationResult {
  const { nodeId, mappedPath, targetNode, localNodeId } = params;

  const mapping = validateProjectNodeMapping({ nodeId, mappedPath });
  if (!mapping.allowed) {
    return mapping;
  }

  if (targetNode?.type !== "remote") {
    return { allowed: true };
  }
  if (localNodeId === undefined) {
    /*
    Fail-open on identity: with no resolvable local identity there is no KNOWN mismatch to refuse
    on, so the mapping-only verdict stands. This is deliberately NOT a fail-open on a known
    mismatch — when the identity resolves and differs from a remote target, the refusal below is
    unconditional.
    */
    return { allowed: true };
  }
  if (nodeId === localNodeId) {
    // The routed node IS this engine: it owns the dispatch and must stay free to claim the card.
    return { allowed: true };
  }

  return {
    allowed: false,
    code: "remote-node-owned-elsewhere",
    reason: `Execution blocked: task is routed to remote node ${nodeId}, which is owned by another engine; this node must not dispatch it`,
  };
}