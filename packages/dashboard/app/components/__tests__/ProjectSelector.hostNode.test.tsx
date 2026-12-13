/*
FNXC:ProjectHostNodeChip 2026-12-13-21:47 (RUFU-1461):
Operator directive 2026-12-13: the project picker must show WHERE each project is hosted —
the owner node's name when `project.nodeId` resolves in the registry, the central `local`
node's name for ownerless projects, and NOTHING when the registry cannot name it (never a
fabricated node). The registry arrives through the shared NodeRegistryProvider, the same
snapshot the card chips use.
*/
import React from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ProjectSelector } from "../ProjectSelector";
import { NodeRegistryProvider } from "../../context/NodeRegistryContext";
import type { ProjectInfo, NodeInfo } from "../../api";

vi.mock("../../hooks/useProjectBookmarks", () => ({
  useProjectBookmarks: () => ({
    bookmarkedIds: new Set<string>(),
    toggleBookmark: vi.fn(),
    isBookmarked: () => false,
  }),
}));

function makeProject(overrides: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    id: "proj_runfusion",
    name: "RunFusion",
    path: "/home/schindler/git/Fusion",
    status: "active",
    isolationMode: "in-process",
    nodeId: "node_rufu",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

const localNode: NodeInfo = {
  id: "node_local",
  name: "local",
  type: "local",
  status: "online",
  maxConcurrent: 4,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const rufuNode: NodeInfo = {
  ...localNode,
  id: "node_rufu",
  name: "rufu",
  type: "remote",
  url: "http://192.168.12.5:4042",
};

/* The selector renders nothing for a single project (allowSingleProject=false default), so every
   case carries a second, unremarked project to keep the dropdown alive. */
const fillerProject = makeProject({ id: "proj_filler", name: "Filler", nodeId: undefined });

function renderSelector(projects: ProjectInfo[], currentProject: ProjectInfo | null = null) {
  return render(
    <NodeRegistryProvider nodes={[localNode, rufuNode]}>
      <ProjectSelector projects={projects} currentProject={currentProject} />
    </NodeRegistryProvider>,
  );
}

describe("ProjectSelector host node chip", () => {
  it("shows the owner node name on the trigger and on dropdown rows", () => {
    const project = makeProject();
    // The selected project is not re-listed in the dropdown (displayProjects.others excludes the
    // current pick), so the trigger chip and the filler row's chip are the two observable surfaces.
    renderSelector([project, fillerProject], project);
    fireEvent.click(screen.getByTestId("project-selector-trigger"));
    expect(screen.getAllByTestId("project-host-node-proj_runfusion").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("on rufu")).toBeTruthy();
    expect(screen.getAllByTestId("project-host-node-proj_filler").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("on local")).toBeTruthy();
  });

  it("falls back to the central local node for ownerless projects", () => {
    const project = makeProject({ id: "proj_other", name: "Other", nodeId: undefined });
    renderSelector([project, fillerProject]);
    fireEvent.click(screen.getByTestId("project-selector-trigger"));
    expect(screen.getAllByTestId("project-host-node-proj_other").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("on local").length).toBeGreaterThanOrEqual(1);
  });

  it("renders nothing when the owner id resolves to no registry entry", () => {
    const project = makeProject({ nodeId: "node_gone" });
    renderSelector([project, fillerProject]);
    fireEvent.click(screen.getByTestId("project-selector-trigger"));
    expect(screen.queryByTestId("project-host-node-proj_runfusion")).toBeNull();
  });

  it("degrades to no chip when the registry is empty (no provider data)", () => {
    render(
      <ProjectSelector projects={[makeProject(), fillerProject]} currentProject={null} />,
    );
    fireEvent.click(screen.getByTestId("project-selector-trigger"));
    // With an empty registry NOTHING is named — not the owner project and not the filler's
    // ownerless fallback either. The chip is registry-or-nothing, never a fabricated name.
    expect(screen.queryByTestId("project-host-node-proj_runfusion")).toBeNull();
    expect(screen.queryByTestId("project-host-node-proj_filler")).toBeNull();
  });
});
