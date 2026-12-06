import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { WorkspaceReposCard } from "./WorkspaceReposCard";

/*
FNXC:Workspace 2026-12-05-13:45 (RUFU-528):
The card is the only surface an operator sees for a workspace that is ALREADY saved on a
nonconforming root: refusals reach writers only, so a project whose members keep failing
acquisition would otherwise look healthy here. These cases pin both halves — the notice appears
when the route reports the root shape, and it stays absent (no new DOM, no new copy) for a
conforming project.
*/
const ROOT_SENTENCE =
  'Workspace mode requires a project root that is not itself a Git repository: a workspace is a plain parent directory whose direct children are independent Git repositories. Move the project root up to that parent directory (or remove the root\'s stray ".git"), then add the members again. See docs/workspaces.md.';

const { fetchWorkspaceRepos } = vi.hoisted(() => ({ fetchWorkspaceRepos: vi.fn() }));

vi.mock("../../../api/agents/agents", () => ({
  fetchWorkspaceRepos,
  addWorkspaceRepo: vi.fn(async () => ({ repos: [], outcome: "added" })),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string) => fallback,
  }),
}));

beforeEach(() => {
  fetchWorkspaceRepos.mockReset();
});

describe("WorkspaceReposCard root-shape notice", () => {
  it("warns about an already-saved workspace whose root is a Git repository", async () => {
    fetchWorkspaceRepos.mockResolvedValue({
      repos: ["lager-2026", "lager-manager"],
      available: [],
      rootRepository: true,
      rootRepositoryReason: ROOT_SENTENCE,
    });

    render(<WorkspaceReposCard projectId="p1" />);

    const notice = await screen.findByTestId("workspace-root-repository-warning");
    // The server sentence is quoted verbatim: rewording it here would fork the operator's
    // single explanation of the supported shape and remedy.
    expect(notice.textContent).toBe(ROOT_SENTENCE);
    expect(screen.getByText("lager-2026")).toBeTruthy();
  });

  it("renders no notice for a conforming workspace root", async () => {
    fetchWorkspaceRepos.mockResolvedValue({ repos: ["api", "web"], available: [] });

    render(<WorkspaceReposCard projectId="p1" />);

    expect(await screen.findByText("api")).toBeTruthy();
    expect(screen.queryByTestId("workspace-root-repository-warning")).toBeNull();
  });

  it("falls back to translated copy when the flag arrives without a sentence", async () => {
    fetchWorkspaceRepos.mockResolvedValue({ repos: ["api"], rootRepository: true });

    render(<WorkspaceReposCard projectId="p1" />);

    const notice = await screen.findByTestId("workspace-root-repository-warning");
    expect(notice.textContent).toContain("not a supported workspace shape");
  });
});
