import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProjectCard } from "../ProjectCard";
import type { RegisteredProject, ProjectHealth } from "@fusion/core";

/*
FNXC:DefaultProjectWritableFromUI 2026-12-18-02:34 (RUFU-270):
The project card grid (desktop Projects page AND the mobile Projects drawer, which renders this same
card) had NO default-project affordance before this card. These tests pin:
- zero `project-default-badge` nodes while no default exists, exactly ONE on the default card;
- a real <button> action (the card rows are NOT buttons, unlike the selector rows) with
  title + aria-label + data-testid, offering Set as default / Clear default;
- the press holds aria-busy for the length of the returned promise and cannot double-fire;
- a card without the host handler shows no action button.
*/

vi.mock("lucide-react", () => ({
  Play: () => <span data-testid="play-icon" />,
  Pause: () => <span data-testid="status-pause-icon" />,
  Square: () => <span data-testid="stop-icon" />,
  AlertCircle: () => <span data-testid="alert-icon" />,
  Loader2: () => <span data-testid="loader-icon" />,
  MoreHorizontal: () => null,
  Trash2: () => <span data-testid="trash-icon" />,
  Folder: () => <span data-testid="folder-icon" />,
  ArrowRight: () => <span data-testid="arrow-icon" />,
  Power: () => <span data-testid="power-icon" />,
  PowerOff: () => <span data-testid="power-off-icon" />,
}));

function makeProject(overrides: Partial<RegisteredProject & { isDefault?: boolean }> = {}): RegisteredProject & { isDefault?: boolean } {
  return {
    id: "proj_abc123",
    name: "Test Project",
    path: "/home/user/projects/test",
    status: "active",
    isolationMode: "in-process",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const HEALTH: ProjectHealth = {
  projectId: "proj_abc123",
  status: "active",
  activeTaskCount: 5,
  inFlightAgentCount: 2,
  totalTasksCompleted: 100,
  totalTasksFailed: 3,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const noop = () => {};

afterEach(() => {
  vi.useRealTimers();
});

describe("ProjectCard default-project affordance", () => {
  it("renders no badge and a Set-as-default action when no default exists", () => {
    render(
      <ProjectCard
        project={makeProject()}
        health={HEALTH}
        onSelect={noop}
        onPause={noop}
        onResume={noop}
        onRemove={noop}
        onSetDefaultProject={vi.fn()}
      />,
    );

    expect(screen.queryAllByTestId("project-default-badge")).toHaveLength(0);
    const action = screen.getByTestId("project-set-default");
    expect(action.tagName).toBe("BUTTON");
    expect(action.getAttribute("aria-label")).toBe("Set as default");
    expect(action.getAttribute("title")).toBe("Set as default");
    expect(screen.queryByTestId("project-clear-default")).toBeNull();
  });

  it("renders exactly one badge and a Clear-default action for the default card", () => {
    render(
      <ProjectCard
        project={makeProject({ isDefault: true })}
        health={HEALTH}
        onSelect={noop}
        onPause={noop}
        onResume={noop}
        onRemove={noop}
        onSetDefaultProject={vi.fn()}
      />,
    );

    expect(screen.getAllByTestId("project-default-badge")).toHaveLength(1);
    const action = screen.getByTestId("project-clear-default");
    expect(action.getAttribute("aria-label")).toBe("Clear default");
    expect(screen.queryByTestId("project-set-default")).toBeNull();
  });

  it("calls the handler with next=true (or next=false for the default) and holds aria-busy while pending", async () => {
    const user = userEvent.setup();
    let settle: (() => void) | undefined;
    const onSetDefaultProject = vi.fn(() => new Promise<void>((resolve) => {
      settle = resolve;
    }));

    render(
      <ProjectCard
        project={makeProject()}
        health={HEALTH}
        onSelect={noop}
        onPause={noop}
        onResume={noop}
        onRemove={noop}
        onSetDefaultProject={onSetDefaultProject}
      />,
    );

    const action = screen.getByTestId("project-set-default");
    await user.click(action);
    expect(onSetDefaultProject).toHaveBeenCalledTimes(1);
    expect(onSetDefaultProject.mock.calls[0][0].id).toBe("proj_abc123");
    expect(onSetDefaultProject.mock.calls[0][1]).toBe(true);

    // Pending: the control announces aria-busy and cannot double-fire.
    await waitFor(() => expect(action.getAttribute("aria-busy")).toBe("true"));
    await user.click(action);
    expect(onSetDefaultProject).toHaveBeenCalledTimes(1);

    settle?.();
    await waitFor(() => expect(action.getAttribute("aria-busy")).toBeNull());
  });

  it("clears with next=false for the default card", async () => {
    const user = userEvent.setup();
    const onSetDefaultProject = vi.fn();

    render(
      <ProjectCard
        project={makeProject({ isDefault: true })}
        health={HEALTH}
        onSelect={noop}
        onPause={noop}
        onResume={noop}
        onRemove={noop}
        onSetDefaultProject={onSetDefaultProject}
      />,
    );

    await user.click(screen.getByTestId("project-clear-default"));
    expect(onSetDefaultProject).toHaveBeenCalledTimes(1);
    expect(onSetDefaultProject.mock.calls[0][1]).toBe(false);
  });

  it("renders no action button when the host passes no handler (badge alone is never a click target)", () => {
    render(
      <ProjectCard
        project={makeProject({ isDefault: true })}
        health={HEALTH}
        onSelect={noop}
        onPause={noop}
        onResume={noop}
        onRemove={noop}
      />,
    );

    expect(screen.getAllByTestId("project-default-badge")).toHaveLength(1);
    expect(screen.queryByTestId("project-set-default")).toBeNull();
    expect(screen.queryByTestId("project-clear-default")).toBeNull();
    const badge = screen.getByTestId("project-default-badge");
    expect(badge.tagName).not.toBe("BUTTON");
    expect(badge.onclick).toBeNull();
  });
});