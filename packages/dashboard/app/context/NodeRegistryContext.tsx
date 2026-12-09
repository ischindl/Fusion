/*
FNXC:NodeRegistryContext 2026-12-09-01:30:
Operator decision 2026-12-09: one board must show WHERE each task executes. Delegated tasks are
central-board rows (the dispatch wire is claim-based: central.task_claims), so the chip belongs on
the local card — but the card renderer tree (Column, WorktreeGroup, DockTaskList, search popover)
must not prop-drill the registry through every container, and useNodes() polls every 10 s so a
per-card hook would multiply the poll by the card count. This context carries the already-fetched
registry snapshot down from AppInner (the single useNodes() owner) to the card surfaces.
*/

import { createContext, useContext, useMemo } from "react";
import type { NodeInfo } from "../api";

/** id -> node snapshot of the central node registry. Empty when no registry data exists. */
export type NodeRegistry = Map<string, NodeInfo>;

const EMPTY_REGISTRY: NodeRegistry = new Map();

const NodeRegistryContext = createContext<NodeRegistry>(EMPTY_REGISTRY);

export interface NodeRegistryProviderProps {
  /** The registry snapshot fetched by the single useNodes() owner (AppInner). */
  nodes: NodeInfo[];
  children: React.ReactNode;
}

export function NodeRegistryProvider({ nodes, children }: NodeRegistryProviderProps) {
  const registry = useMemo<NodeRegistry>(
    () => new Map(nodes.map((node) => [node.id, node])),
    [nodes],
  );
  return <NodeRegistryContext.Provider value={registry}>{children}</NodeRegistryContext.Provider>;
}

/**
 * Read-only access to the node registry for card surfaces.
 * Returns an empty map outside a provider, so consumers degrade to "no chip"
 * instead of throwing — the supported degradation, never a fabricated node.
 */
export function useNodeRegistry(): NodeRegistry {
  return useContext(NodeRegistryContext);
}
