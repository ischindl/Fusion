import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProjectSelector } from "../ProjectSelector";
import type { ProjectInfo } from "../../api";

/*
FNXC:DefaultProjectWritableFromUI 2026-12-18-02:34 (RUFU-270):
The desktop project dropdown had NO default-project affordance before this card. These tests pin:
- zero `project-default-badge` nodes while no default exists, exactly ONE after;
- the action appears on ALL THREE row paths (bookmarked, recent, others) — fixing one or two is the
  repeat-fix defect this card exists to prevent;
- firing it (click, or Tab + Enter/Space) calls the handler with the right project and `next` value
  WITHOUT selecting the row or closing the dropdown (the row is a <button>; the action is a
  role="button" span with stopPropagation);
- picker hosts (the TaskTransferModal shape) that pass no `onSetDefaultProject` render byte-identical
  rows with no affordance;
- a rejected handler changes nothing on screen (the hook applies the rewrite only after the request
  resolves, so there is nothing to roll back).

Viewport note: jsdom does not evaluate CSS media queries — the 768 px and 390 px dimensions are
CSS-owned (ProjectSelector.css token-only rules, pinned by the repo's CSS-fixture tests), and both
breakpoints render this same DOM. The behavioral assertions below are viewport-independent by design.
*/

const BOOKMARKED = new Set<string>();
const toggleBookmark = vi.fn();

vi.mock("../../hooks/useProjectBookmarks", () => ({
  useProjectBookmarks: () => ({
    bookmarkedIds: BOOKMARKED,
    toggleBookmark,
    isBookmarked: (id: string) => BOOKMARKED.has(id),
  }),
}));

vi.mock("lucide-react", async () => {
  const actual = await vi.importActual("lucide-react");
  return {
    ...actual,
    ChevronDown: () => <span data-testid="chevron-icon" />,
    Check: () => <span data-testid="check-icon" />,
    Folder: () => <span data-testid="folder-icon" />,
    Grid3X3: () => <span data-testid="grid-icon" />,
    Search: () => <span data-testid="search-icon" />,
    Clock: () => <span data-testid="clock-icon" />,
    Star: () => <span data-testid="star-icon" />,
    X: () => <span data-testid="x-icon" />,
  };
});

function project(id: string, name: string, overrides: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    id,
    name,
    path: `/srv/${id}`,
    status: "active",
    isolationMode: "in-process",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const CURRENT = project("proj-current", "proj-current");
const BOOKMARKED_PROJECT = project("proj-bookmarked", "proj-bookmarked");
const RECENT_PROJECT = project("proj-recent", "proj-recent");
const OTHER_PROJECT = project("proj-other", "proj-other");
const ALL = [CURRENT, BOOKMARKED_PROJECT, RECENT_PROJECT, OTHER_PROJECT];

function openCombo(onSetDefaultProject: (project: ProjectInfo, next: boolean) => void | Promise<void> = vi.fn(), overrides: Partial<Parameters<typeof ProjectSelector>[0]> = {}) {
  const result = render(
    <ProjectSelector
      projects={ALL}
      currentProject={CURRENT}
      onSelect={vi.fn()}
      onViewAll={vi.fn()}
      recentProjectIds={["proj-recent"]}
      allowSingleProject
      onSetDefaultProject={onSetDefaultProject}
      {...overrides}
    />,
  );
  return result;
}

beforeEach(() => {
  vi.clearAllMocks();
  BOOKMARKED.clear();
  BOOKMARKED.add("proj-bookmarked");
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(cleanup);

describe("ProjectSelector default-project affordance", () => {
  it("renders zero badges and a Set-as-default action on every row path when no default exists", async () => {
    const user = userEvent.setup();
    openCombo(vi.fn());
    await user.click(screen.getByTestId("project-selector-trigger"));

    expect(screen.queryAllByTestId("project-default-badge")).toHaveLength(0);
    // All three row paths carry the action: bookmarked, recent, others.
    expect(screen.getByTestId("project-set-default-proj-bookmarked")).toBeDefined();
    expect(screen.getByTestId("project-set-default-proj-recent")).toBeDefined();
    expect(screen.getByTestId("project-set-default-proj-other")).toBeDefined();
  });

  it("renders exactly one badge and a Clear-default action after a default exists", async () => {
    const user = userEvent.setup();
    openCombo(vi.fn(), { projects: ALL.map((p) => p.id === "proj-other" ? { ...p, isDefault: true } : p) });
    await user.click(screen.getByTestId("project-selector-trigger"));

    expect(screen.getAllByTestId("project-default-badge")).toHaveLength(1);
    expect(screen.getByTestId("project-default-badge").textContent).toBe("Default");
    expect(screen.getByTestId("project-clear-default-proj-other")).toBeDefined();
    expect(screen.queryByTestId("project-set-default-proj-other")).toBeNull();
    // Non-default rows keep the set action.
    expect(screen.getByTestId("project-set-default-proj-bookmarked")).toBeDefined();
    expect(screen.getByTestId("project-set-default-proj-recent")).toBeDefined();
  });

  it("accepts the defaultProjectId prop when rows do not carry isDefault", async () => {
    const user = userEvent.setup();
    openCombo(vi.fn(), { defaultProjectId: "proj-recent" });
    await user.click(screen.getByTestId("project-selector-trigger"));

    expect(screen.getAllByTestId("project-default-badge")).toHaveLength(1);
    expect(screen.getByTestId("project-clear-default-proj-recent")).toBeDefined();
  });

  it("calls the handler with the right project and next=true on click without selecting the row", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onSetDefaultProject = vi.fn();
    render(
      <ProjectSelector
        projects={ALL}
        currentProject={CURRENT}
        onSelect={onSelect}
        onViewAll={vi.fn()}
        recentProjectIds={["proj-recent"]}
        allowSingleProject
        onSetDefaultProject={onSetDefaultProject}
      />,
    );
    await user.click(screen.getByTestId("project-selector-trigger"));
    await user.click(screen.getByTestId("project-set-default-proj-other"));

    expect(onSetDefaultProject).toHaveBeenCalledTimes(1);
    const [calledProject, next] = onSetDefaultProject.mock.calls[0];
    expect(calledProject.id).toBe("proj-other");
    expect(next).toBe(true);
    // The row was not selected and the dropdown stayed open.
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByTestId("project-selector-dropdown")).toBeDefined();
  });

  it("fires on Enter and Space via keyboard and passes next=false for the default row", async () => {
    const user = userEvent.setup();
    const onSetDefaultProject = vi.fn();
    openCombo(onSetDefaultProject, { projects: ALL.map((p) => p.id === "proj-other" ? { ...p, isDefault: true } : p) });
    await user.click(screen.getByTestId("project-selector-trigger"));

    const action = screen.getByTestId("project-clear-default-proj-other");
    action.focus();
    await user.keyboard("{Enter}");
    expect(onSetDefaultProject).toHaveBeenCalledTimes(1);
    expect(onSetDefaultProject.mock.calls[0][1]).toBe(false);

    await user.keyboard("{ }");
    expect(onSetDefaultProject).toHaveBeenCalledTimes(2);
    expect(onSetDefaultProject.mock.calls[1][1]).toBe(false);
  });

  it("renders no affordance for picker hosts that pass no handler (TaskTransferModal shape)", async () => {
    const user = userEvent.setup();
    // The transfer-modal mount: no onViewAll and critically no onSetDefaultProject — the optional-prop
    // gate must keep the rows byte-identical, so render with the prop genuinely absent.
    render(
      <ProjectSelector
        projects={ALL}
        currentProject={CURRENT}
        onSelect={vi.fn()}
        allowSingleProject
      />,
    );
    await user.click(screen.getByTestId("project-selector-trigger"));

    expect(screen.queryAllByTestId("project-default-badge")).toHaveLength(0);
    expect(screen.queryByTestId(/^project-set-default-/)).toBeNull();
    expect(screen.queryByTestId(/^project-clear-default-/)).toBeNull();
    for (const row of screen.getAllByTestId(/^project-selector-item-/)) {
      expect(within(row).queryByText("Set as default")).toBeNull();
    }
  });

  it("leaves every row byte-identical when the host handler rejects", async () => {
    const user = userEvent.setup();
    // The hook awaits the request BEFORE rewriting the list, so a rejection never reaches the DOM:
    // the badge state on screen is the server-projected state and nothing else.
    const onSetDefaultProject = vi.fn(async () => {
      throw new Error("network down");
    });
    openCombo(onSetDefaultProject as (project: ProjectInfo, next: boolean) => Promise<void>);
    await user.click(screen.getByTestId("project-selector-trigger"));

    await user.click(screen.getByTestId("project-set-default-proj-other"));
    await vi.waitFor(() => expect(onSetDefaultProject).toHaveBeenCalledTimes(1));

    expect(screen.queryAllByTestId("project-default-badge")).toHaveLength(0);
    expect(screen.getByTestId("project-set-default-proj-other")).toBeDefined();
  });
});