import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ProjectInfo } from "@fusion/core";

/*
FNXC:PlatformHandoff 2026-12-10-15:10 (RUFU-227):
Behavioral coverage for the global "Platform project" settings row. The empty-means-off contract
(undef value renders the no-configured state and never calls onChange until the operator acts) and
the reuse contract (the picker is ProjectSelector, so selecting fires the operator's onChange with
the project id) are asserted as rendered behavior, never as source text.

The narrow-viewport assertions are STRUCTURAL CSS guards, not jsdom layout claims: jsdom never
applies @media, and ProjectSelector.css globally hides `.project-selector` on phones, so the
re-show override in GlobalSettingsPlatformProject.css is pinned the same documented way
RUFU-211 pinned the transfer modal's copy.
*/

const fetchProjectsMock = vi.hoisted(() => vi.fn());
vi.mock("../../api", () => ({
  fetchProjects: (...args: unknown[]) => fetchProjectsMock(...args),
}));

const mockToggleBookmark = vi.fn();
let mockBookmarkedIds: Set<string> = new Set();
vi.mock("../../hooks/useProjectBookmarks", () => ({
  useProjectBookmarks: () => ({
    bookmarkedIds: mockBookmarkedIds,
    toggleBookmark: mockToggleBookmark,
    isBookmarked: (id: string) => mockBookmarkedIds.has(id),
  }),
}));

function makeProject(overrides: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    id: "proj_platform",
    name: "RunFusion Platform",
    path: "/home/user/projects/fusion",
    status: "active",
    isolationMode: "in-process",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastActivityAt: new Date().toISOString(),
    ...overrides,
  };
}

async function renderRow(value: string | undefined) {
  const onChange = vi.fn();
  const { GlobalSettingsPlatformProject } = await import("../GlobalSettingsPlatformProject");
  render(<GlobalSettingsPlatformProject value={value} onChange={onChange} />);
  return { onChange };
}

describe("GlobalSettingsPlatformProject", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBookmarkedIds = new Set();
    fetchProjectsMock.mockResolvedValue([]);
  });

  it("renders the empty state when no platform project is configured", async () => {
    const { onChange } = await renderRow(undefined);
    expect(await screen.findByTestId("platform-project-current")).toHaveTextContent(
      /none configured/i,
    );
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows the selected project name and a Clear button when a project is configured", async () => {
    fetchProjectsMock.mockResolvedValue([makeProject()]);
    const { onChange } = await renderRow("proj_platform");
    expect(await screen.findByTestId("platform-project-current")).toHaveTextContent(
      "RunFusion Platform",
    );
    fireEvent.click(screen.getByTestId("platform-project-clear"));
    // Clearing empties the setting (null-as-delete contract on the store side).
    expect(onChange).toHaveBeenCalledWith(undefined);
  });

  it("lists registered projects in the reused picker and selects via onChange", async () => {
    fetchProjectsMock.mockResolvedValue([
      makeProject(),
      makeProject({ id: "proj_consumer", name: "Consumer Project" }),
    ]);
    const { onChange } = await renderRow(undefined);
    await screen.findByTestId("platform-project-current");

    fireEvent.click(screen.getByTestId("project-selector-trigger"));
    const dropdown = await screen.findByTestId("project-selector-dropdown");
    expect(dropdown).toHaveTextContent("RunFusion Platform");
    expect(dropdown).toHaveTextContent("Consumer Project");

    fireEvent.click(screen.getByText("RunFusion Platform"));
    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith("proj_platform");
    });
  });

  it("reports a load failure without hiding the row or blocking Clear", async () => {
    fetchProjectsMock.mockRejectedValue(new Error("network down"));
    const { onChange } = await renderRow("proj_platform");
    expect(await screen.findByTestId("platform-project-load-error")).toHaveTextContent(
      /could not load the project list/i,
    );
    expect(screen.getByTestId("platform-project-clear")).toBeTruthy();
    fireEvent.click(screen.getByTestId("platform-project-clear"));
    expect(onChange).toHaveBeenCalledWith(undefined);
  });
});

describe("GlobalSettingsPlatformProject.css - narrow-viewport picker operability", () => {
  // Structural guard precedent (RUFU-211): strip comment bodies so guards
  // assert declarations/selectors, never prose.
  const css = readFileSync(resolve(__dirname, "../GlobalSettingsPlatformProject.css"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");

  it("re-shows the reused picker against the ≤768px global hide", () => {
    expect(css).toMatch(
      /^\.platform-project-row__picker\s+\.project-selector\s*\{[^}]*display:\s*inline-flex/m,
    );
  });

  it("re-shows the picker against the data-viewport-mode=mobile global hide", () => {
    expect(css).toMatch(
      /html\[data-viewport-mode="mobile"\]\s+\.platform-project-row__picker\s+\.project-selector\s*\{[^}]*display:\s*inline-flex/,
    );
  });

  it("uses only design tokens (no raw hex/rgba/px besides 0)", () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/rgba?\(/);
    expect(css).not.toMatch(/[1-9]\d*px/);
  });
});