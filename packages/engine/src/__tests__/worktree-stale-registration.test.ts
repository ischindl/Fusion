import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  parseBranchAlreadyCheckedOut,
  parseStaleRegistrationPath,
  recoverStaleRegistration,
  recoverSupersededRegistrationPruneOnly,
} from "../worktree/worktree-stale-registration.js";

const { execMock } = vi.hoisted(() => {
  const mock = vi.fn();
  (mock as any)[Symbol.for("nodejs.util.promisify.custom")] = mock;
  return { execMock: mock };
});

vi.mock("node:child_process", () => ({ exec: execMock, execFile: vi.fn() }));

describe("worktree-stale-registration", () => {
  beforeEach(() => {
    execMock.mockReset();
  });

  it("parseStaleRegistrationPath parses FN-5056 fixture", () => {
    const fixture = `Failed to create worktree: Command failed: git worktree add \"/repo/.worktrees/fast-tiger/.worktrees/happy-olive\" \"fusion/fn-4995\"\nPreparing worktree (checking out 'fusion/fn-4995')\nfatal: '/repo/.worktrees/fast-tiger/.worktrees/happy-olive' is a missing but already registered worktree; use 'add -f' to override, or 'prune' or 'remove' to clear`;
    expect(parseStaleRegistrationPath(fixture)).toBe(
      "/repo/.worktrees/fast-tiger/.worktrees/happy-olive",
    );
  });

  it("parseStaleRegistrationPath returns null for unrelated/empty input", () => {
    expect(parseStaleRegistrationPath("fatal: not a git repository")).toBeNull();
    expect(parseStaleRegistrationPath("")).toBeNull();
  });

  it("recoverStaleRegistration runs prune then remove-force when still registered", async () => {
    execMock
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({ stdout: "worktree /repo/.worktrees/fn-1\n", stderr: "" })
      .mockResolvedValueOnce({ stdout: "", stderr: "" });

    const result = await recoverStaleRegistration({ rootDir: "/repo", worktreePath: "/repo/.worktrees/fn-1" });

    expect(result).toEqual({ recovered: true, actions: ["prune", "remove-force"] });
    expect(execMock).toHaveBeenNthCalledWith(
      1,
      "git worktree prune",
      expect.objectContaining({ cwd: "/repo", timeout: 30000, maxBuffer: 10485760 }),
    );
    expect(execMock).toHaveBeenNthCalledWith(2, "git worktree list --porcelain", expect.any(Object));
    expect(execMock).toHaveBeenNthCalledWith(3, 'git worktree remove --force "/repo/.worktrees/fn-1"', expect.any(Object));
  });

  it("returns recovered false when prune fails", async () => {
    execMock.mockRejectedValueOnce(new Error("prune failed"));

    const result = await recoverStaleRegistration({ rootDir: "/repo", worktreePath: "/repo/.worktrees/fn-1" });

    expect(result.recovered).toBe(false);
    expect(result.actions).toEqual([]);
    expect(result.reason).toContain("prune failed");
  });

  it("swallows remove-force errors when prune succeeds", async () => {
    execMock
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({ stdout: "worktree /repo/.worktrees/fn-1\n", stderr: "" })
      .mockRejectedValueOnce(new Error("path missing"));

    const result = await recoverStaleRegistration({ rootDir: "/repo", worktreePath: "/repo/.worktrees/fn-1" });

    expect(result).toEqual({ recovered: true, actions: ["prune", "remove-force"] });
  });

  it("handles list --porcelain errors as non-fatal and still attempts remove-force", async () => {
    execMock
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockRejectedValueOnce(new Error("list failed"))
      .mockResolvedValueOnce({ stdout: "", stderr: "" });

    const result = await recoverStaleRegistration({ rootDir: "/repo", worktreePath: "/repo/.worktrees/fn-1" });

    expect(result).toEqual({ recovered: true, actions: ["prune", "remove-force"] });
    expect(execMock).toHaveBeenNthCalledWith(3, 'git worktree remove --force "/repo/.worktrees/fn-1"', expect.any(Object));
  });
});

/*
FNXC:WorktreePathRebase 2026-12-16-06:31 (RUFU-538):
The parser and the prune-only recovery for git's "is already checked out at" wording - the sentence a
relocated project routes a card into `refused-foreign-unmerged` while the branch is still its own work
(SANE-480). The recovery bound is the point of these tests: prune clears dead bookkeeping only, and
`git worktree remove --force` is NEVER widened into this path.
*/
describe("parseBranchAlreadyCheckedOut", () => {
  it("parses the SANE-480 production wording", () => {
    const fixture = `fatal: 'fusion/sane-480' is already checked out at '/home/schindler/saneca/lager-manager/.fusion/worktrees/sane-480'`;
    expect(parseBranchAlreadyCheckedOut(fixture)).toEqual({
      branch: "fusion/sane-480",
      registeredPath: "/home/schindler/saneca/lager-manager/.fusion/worktrees/sane-480",
    });
  });

  /*
  FNXC:WorktreePathRebase 2026-12-16-07:55 (RUFU-538):
  git 2.56.1 answers the ATTACH form (a dead, prunable registration) with a different sentence than the
  checkout form: "'<branch>' is already used by worktree at '<path>'". The recovery arm must parse both,
  because which wording git emits depends on the registration's prunability, not on the card's shape.
  */
  it("parses the attach-form wording a dead registration produces on git 2.56.1", () => {
    const fixture = `fatal: 'fusion/fn-6001' is already used by worktree at '/home/schindler/old-root/.fusion/worktrees/fn-6001'`;
    expect(parseBranchAlreadyCheckedOut(fixture)).toEqual({
      branch: "fusion/fn-6001",
      registeredPath: "/home/schindler/old-root/.fusion/worktrees/fn-6001",
    });
  });

  it("returns null for unrelated, empty, or half-formed input", () => {
    expect(parseBranchAlreadyCheckedOut("fatal: not a git repository")).toBeNull();
    expect(parseBranchAlreadyCheckedOut("")).toBeNull();
    expect(parseBranchAlreadyCheckedOut("'branch' is already checked out")).toBeNull();
    expect(parseBranchAlreadyCheckedOut("is already checked out at '/path'")).toBeNull();
  });
});

describe("recoverSupersededRegistrationPruneOnly", () => {
  beforeEach(() => {
    execMock.mockReset();
  });

  it("prunes, verifies the registration is gone, and never runs remove --force", async () => {
    execMock
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({ stdout: "worktree /repo/.worktrees/other\n", stderr: "" });

    const result = await recoverSupersededRegistrationPruneOnly({
      rootDir: "/repo",
      registeredPath: "/old-root/.fusion/worktrees/sane-480",
    });

    expect(result).toEqual({ pruned: true, stillRegistered: false });
    const commands = execMock.mock.calls.map(([command]) => command);
    expect(commands).toEqual(["git worktree prune", "git worktree list --porcelain"]);
    expect(commands.some((command) => String(command).includes("remove"))).toBe(false);
  });

  it("reports stillRegistered when the entry survives prune", async () => {
    execMock
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({ stdout: "worktree /old-root/.fusion/worktrees/sane-480\n", stderr: "" });

    const result = await recoverSupersededRegistrationPruneOnly({
      rootDir: "/repo",
      registeredPath: "/old-root/.fusion/worktrees/sane-480",
    });

    expect(result).toEqual({ pruned: true, stillRegistered: true });
  });

  it("refuses (pruned false) when prune itself fails", async () => {
    execMock.mockRejectedValueOnce(new Error("prune failed"));

    const result = await recoverSupersededRegistrationPruneOnly({
      rootDir: "/repo",
      registeredPath: "/old-root/.fusion/worktrees/sane-480",
    });

    expect(result.pruned).toBe(false);
    expect(result.stillRegistered).toBe(true);
    expect(result.reason).toContain("prune failed");
  });

  it("treats an unreadable post-prune list as still-registered (unknown is never gone)", async () => {
    execMock
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockRejectedValueOnce(new Error("list failed"));

    const result = await recoverSupersededRegistrationPruneOnly({
      rootDir: "/repo",
      registeredPath: "/old-root/.fusion/worktrees/sane-480",
    });

    expect(result.pruned).toBe(true);
    expect(result.stillRegistered).toBe(true);
  });
});
