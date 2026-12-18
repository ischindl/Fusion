import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Header } from "../Header";
import type { ProjectInfo } from "../../api";

/*
FNXC:DefaultProjectWritableFromUI 2026-12-18-02:34 (RUFU-270):
The compact mobile project switch had NO default-project affordance before this card. Its ONE row
renderer serves both the favorites group AND the others group, so one edit covers both — these tests
prove a FAVORITED default and a NON-FAVORITED default both render, with exactly one badge per list,
and that pressing the action never selects a project or closes the switcher.
*/

const mockFetchScripts = vi.fn();

vi.mock("../../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../api")>()),
  fetchScripts: (...args: unknown[]) => mockFetchScripts(...args),
}));

vi.mock("../../hooks/useViewportMode", () => ({
  isTabletTouchViewport: (mode?: string) => mode === "tablet",
  useViewportMode: () => "mobile",
  isShortViewport: () => false,
}));

function makeProject(id: string, name: string, overrides: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    id,
    name,
    path: `/projects/${id}`,
    status: "active",
    isolationMode: "in-process",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function renderMobileHeader(projects: ProjectInfo[], onSetDefaultProject?: (project: ProjectInfo, next: boolean) => void | Promise<void>) {
  const onSelectProject = vi.fn();
  const result = render(
    <Header
      projects={projects}
      currentProject={projects[0]}
      onSelectProject={onSelectProject}
      onOpenSettings={vi.fn()}
      onOpenGitHubImport={vi.fn()}
      {...(onSetDefaultProject ? { onSetDefaultProject } : {})}
    />,
  );
  fireEvent.click(screen.getByTestId("mobile-project-switch-trigger"));
  return { ...result, onSelectProject };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mockFetchScripts.mockResolvedValue({});
  Element.prototype.scrollIntoView = vi.fn();
});

describe("Header mobile project switch default-project affordance", () => {
  it("renders zero badges and a Set-as-default action on every row when no default exists", () => {
    const projects = [
      makeProject("project-one", "Project One"),
      makeProject("project-two", "Project Two"),
    ];
    renderMobileHeader(projects, vi.fn());

    expect(screen.queryAllByTestId("project-default-badge")).toHaveLength(0);
    expect(screen.getByTestId("mobile-project-set-default-project-one")).toBeDefined();
    expect(screen.getByTestId("mobile-project-set-default-project-two")).toBeDefined();
  });

  it("renders exactly one badge for a favorited default and one for a non-favorited default", () => {
    localStorage.setItem("fusion_project_bookmarks", JSON.stringify(["project-two"]));
    const projects = [
      makeProject("project-one", "Project One"),
      makeProject("project-two", "Project Two", { isDefault: true }),
    ];
    renderMobileHeader(projects, vi.fn());

    // The favorited default row (favorites group) carries the badge…
    const favorites = screen.getByTestId("mobile-project-switch-favorites");
    expect(favorites).toHaveTextContent("Project Two");
    expect(screen.getAllByTestId("project-default-badge")).toHaveLength(1);
    expect(screen.getByTestId("mobile-project-clear-default-project-two")).toBeDefined();
    // …and the non-favorited rows keep the set action in the others group.
    const others = screen.getByTestId("mobile-project-switch-others");
    expect(others).toHaveTextContent("Project One");
    expect(screen.getByTestId("mobile-project-set-default-project-one")).toBeDefined();
  });

  it("renders a non-favorited default badge in the others group", () => {
    const projects = [
      makeProject("project-one", "Project One", { isDefault: true }),
      makeProject("project-two", "Project Two"),
    ];
    renderMobileHeader(projects, vi.fn());

    expect(screen.getAllByTestId("project-default-badge")).toHaveLength(1);
    expect(screen.getByTestId("mobile-project-clear-default-project-one")).toBeDefined();
  });

  it("calls the handler with the right project and next value on click without selecting or closing", async () => {
    const user = userEvent.setup();
    const onSetDefaultProject = vi.fn();
    const projects = [
      makeProject("project-one", "Project One"),
      makeProject("project-two", "Project Two", { isDefault: true }),
    ];
    const { onSelectProject } = renderMobileHeader(projects, onSetDefaultProject);

    await user.click(screen.getByTestId("mobile-project-set-default-project-one"));
    expect(onSetDefaultProject).toHaveBeenCalledTimes(1);
    expect(onSetDefaultProject.mock.calls[0][0].id).toBe("project-one");
    expect(onSetDefaultProject.mock.calls[0][1]).toBe(true);

    await user.click(screen.getByTestId("mobile-project-clear-default-project-two"));
    expect(onSetDefaultProject).toHaveBeenCalledTimes(2);
    expect(onSetDefaultProject.mock.calls[1][0].id).toBe("project-two");
    expect(onSetDefaultProject.mock.calls[1][1]).toBe(false);

    // Neither press selected a project, and the switcher stayed open.
    expect(onSelectProject).not.toHaveBeenCalled();
    expect(screen.getByTestId("mobile-project-switch-dropdown")).toBeDefined();
  });

  it("renders no affordance when the host passes no handler", () => {
    const projects = [
      makeProject("project-one", "Project One", { isDefault: true }),
      makeProject("project-two", "Project Two"),
    ];
    renderMobileHeader(projects);

    expect(screen.queryByTestId(/^mobile-project-set-default-/)).toBeNull();
    expect(screen.queryByTestId(/^mobile-project-clear-default-/)).toBeNull();
  });
});