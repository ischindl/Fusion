import type { NodeInfo, ProjectInfoWithSource, ProjectNodeAvailability } from "../api";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function getNodeMappingsForProject(project: ProjectInfoWithSource): ProjectNodeAvailability[] {
  const mappings = project.nodeMappings ?? [];
  return mappings
    .filter((mapping) => isNonEmptyString(mapping.nodeId) && isNonEmptyString(mapping.path))
    .map((mapping) => ({
      nodeId: mapping.nodeId,
      nodeName: mapping.nodeName,
      path: mapping.path,
      available: mapping.available !== false,
    }));
}

export function getAvailableNodeMappingsForNode(
  project: ProjectInfoWithSource,
  node: NodeInfo,
): ProjectNodeAvailability[] {
  return getNodeMappingsForProject(project).filter(
    (mapping) => mapping.nodeId === node.id && mapping.available,
  );
}

export function isProjectAvailableOnNode(project: ProjectInfoWithSource, node: NodeInfo): boolean {
  return getAvailableNodeMappingsForNode(project, node).length > 0;
}

export function getProjectsForNode(projects: ProjectInfoWithSource[], node: NodeInfo): ProjectInfoWithSource[] {
  return projects.filter((project) => isProjectAvailableOnNode(project, node));
}

export function getProjectCountForNode(projects: ProjectInfoWithSource[], node: NodeInfo): number {
  return getProjectsForNode(projects, node).length;
}

/*
FNXC:NodeOwnershipMetric 2026-12-13-20:21:
OWNERSHIP and AVAILABILITY are different numbers and the node cards were conflating them.
Availability (getProjectsForNode above) counts the folded (node, path) legs, and a remote node that
mirrors the central registry re-reports EVERY project — the master stamps each report with the
reporting node's id (register-project-routes.ts), so a shared-DB mirror made that node "available"
for all 26 projects and its card read 26 while it owns exactly one. Measured on the operator's board
2026-12-13: local-2 card "Projects 26" (truth: 1, RunFusion, whose row carries node_id=local-2).
The owned projection answers the question the card metric and the modal's Projects section actually
ask: which project ROWS name this node as their owner (projects.node_id). Folded availability keeps
feeding the node chips and the "All Nodes" filter (RUFU-1429's invariant) and the node-scoped work
view keeps showing owned ∪ mapped — only the ownership metric changed.
*/
export function getOwnedProjectsForNode(
  projects: ProjectInfoWithSource[],
  node: NodeInfo,
): ProjectInfoWithSource[] {
  return projects.filter((project) => project.nodeId === node.id);
}

export function getOwnedProjectCountForNode(
  projects: ProjectInfoWithSource[],
  node: NodeInfo,
): number {
  return getOwnedProjectsForNode(projects, node).length;
}

export function resolveNodeDisplayName(
  nodeId: string,
  mapping: ProjectNodeAvailability | undefined,
  nodes: NodeInfo[],
  project: ProjectInfoWithSource,
): string {
  const nodeMatch = nodes.find((node) => node.id === nodeId);
  if (nodeMatch?.name) return nodeMatch.name;
  if (mapping?.nodeName) return mapping.nodeName;
  if (project._sourceNodeName) return project._sourceNodeName;
  return nodeId;
}

export function getUnassignedProjectCount(projects: ProjectInfoWithSource[]): number {
  return projects.filter((project) => getNodeMappingsForProject(project).length === 0).length;
}
