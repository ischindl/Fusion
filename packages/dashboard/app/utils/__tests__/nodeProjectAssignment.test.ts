import { describe, it, expect } from "vitest";
import {
  getAvailableNodeMappingsForNode,
  getNodeMappingsForProject,
  getOwnedProjectCountForNode,
  getOwnedProjectsForNode,
  getProjectCountForNode,
  getProjectsForNode,
  getUnassignedProjectCount,
  isProjectAvailableOnNode,
  resolveNodeDisplayName,
} from "../nodeProjectAssignment";
import type { NodeInfo, ProjectInfoWithSource } from "../../api";

function makeNode(overrides: Partial<NodeInfo> = {}): NodeInfo {
  return {
    id: "node-1",
    name: "Node One",
    type: "local",
    status: "online",
    maxConcurrent: 2,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectInfoWithSource> = {}): ProjectInfoWithSource {
  return {
    id: "proj-1",
    name: "Project One",
    path: "/workspace/project-one",
    status: "active",
    isolationMode: "in-process",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    nodeMappings: [],
    ...overrides,
  };
}

describe("nodeProjectAssignment", () => {
  it("normalizes mapping entries and defaults available=true", () => {
    const project = makeProject({
      nodeMappings: [
        { nodeId: "node-1", path: "/mnt/one", available: true },
        { nodeId: "node-2", path: "/mnt/two", available: false },
        { nodeId: "", path: "/bad", available: true },
      ],
    });

    expect(getNodeMappingsForProject(project)).toEqual([
      { nodeId: "node-1", path: "/mnt/one", available: true, nodeName: undefined },
      { nodeId: "node-2", path: "/mnt/two", available: false, nodeName: undefined },
    ]);
  });

  it("filters available mappings for a given node", () => {
    const project = makeProject({
      nodeMappings: [
        { nodeId: "node-1", path: "/mnt/live", available: true },
        { nodeId: "node-1", path: "/mnt/down", available: false },
      ],
    });
    const node = makeNode({ id: "node-1" });

    expect(getAvailableNodeMappingsForNode(project, node)).toEqual([
      { nodeId: "node-1", path: "/mnt/live", available: true, nodeName: undefined },
    ]);
    expect(isProjectAvailableOnNode(project, node)).toBe(true);
  });

  it("builds project lists and counts from available mappings only", () => {
    const node = makeNode({ id: "node-1" });
    const projects = [
      makeProject({ id: "proj-a", nodeMappings: [{ nodeId: "node-1", path: "/a", available: true }] }),
      makeProject({ id: "proj-b", nodeMappings: [{ nodeId: "node-1", path: "/b", available: false }] }),
      makeProject({ id: "proj-c", nodeMappings: [{ nodeId: "node-2", path: "/c", available: true }] }),
    ];

    expect(getProjectsForNode(projects, node).map((project) => project.id)).toEqual(["proj-a"]);
    expect(getProjectCountForNode(projects, node)).toBe(1);
  });

  it("resolves display names in canonical order", () => {
    const nodes = [makeNode({ id: "node-1", name: "Primary Node" })];
    const project = makeProject({ _sourceNodeName: "Source Node" });

    expect(resolveNodeDisplayName("node-1", { nodeId: "node-1", path: "/a", available: true, nodeName: "Mapping Name" }, nodes, project)).toBe("Primary Node");
    expect(resolveNodeDisplayName("node-2", { nodeId: "node-2", path: "/b", available: true, nodeName: "Mapping Name" }, nodes, project)).toBe("Mapping Name");
    expect(resolveNodeDisplayName("node-3", undefined, nodes, project)).toBe("Source Node");
    expect(resolveNodeDisplayName("node-4", undefined, nodes, makeProject({ _sourceNodeName: undefined }))).toBe("node-4");
  });

  it("counts unassigned projects as projects without mappings", () => {
    expect(getUnassignedProjectCount([
      makeProject({ id: "proj-a", nodeMappings: [] }),
      makeProject({ id: "proj-b", nodeMappings: [{ nodeId: "node-1", path: "/b", available: true }] }),
    ])).toBe(1);
  });
});

/*
FNXC:NodeOwnershipMetric 2026-12-13-20:21:
Ownership vs availability is the split the node cards got wrong: a shared-DB mirror node re-reports
the whole registry and every folded leg used to count as that node's project (local-2 read 26 while
owning one). These pin the two projections apart on purpose — the same fixture answers 1 owned and
3 available.
*/
describe("nodeProjectAssignment ownership projection", () => {
  const node = makeNode({ id: "node-1" });

  it("counts only rows whose own nodeId names the node, never folded availability", () => {
    const owned = makeProject({
      id: "proj-owned",
      nodeId: "node-1",
      nodeMappings: [{ nodeId: "node-1", path: "/workspace/project-one", available: true }],
    });
    const mirrorFold = makeProject({
      id: "proj-folded",
      nodeMappings: [{ nodeId: "node-1", path: "/mirror/only", available: true }],
    });
    const otherOwner = makeProject({ id: "proj-other", nodeId: "node-2" });

    expect(getOwnedProjectCountForNode([owned, mirrorFold, otherOwner], node)).toBe(1);
    expect(getOwnedProjectsForNode([owned, mirrorFold, otherOwner], node).map((p) => p.id)).toEqual(["proj-owned"]);
    // availability keeps its wider answer: the chips and All-Nodes filter still match the folded leg
    expect(getProjectCountForNode([owned, mirrorFold, otherOwner], node)).toBe(2);
  });

  it("treats a node with no owned rows as zero, independent of mappings pointing at it", () => {
    const foldedOnly = makeProject({
      nodeMappings: [{ nodeId: "node-1", path: "/mnt/one", available: true }],
    });
    expect(getOwnedProjectCountForNode([foldedOnly], node)).toBe(0);
  });
});
