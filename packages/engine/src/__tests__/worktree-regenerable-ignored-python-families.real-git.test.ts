/*
FNXC:WorktreeCleanup 2026-12-14-07:55 (RUFU-1276):
The reporting board measured 22 GiB of unreleasable merged worktrees because the engine's
regenerable-ignored allowlist knew neither `<pkg>.egg-info/` (setuptools writes it for an editable
install) nor `.ruff_cache/` (ruff's own cache), and `classifyWorktreeRemovalContent` requires EVERY
ignored row to be recognized - one unknown family pinned a whole checkout forever while its refusal
line ("uncommitted or ignored content present") repeated on every sweep.

This suite proves the widened classifier through the PUBLIC removal door with real git, never by
poking private functions:

- AC1/AC2 (automated half): a worktree whose tip is already merged into the integration branch and
  whose only ignored content is the two Python families is released - the directory is gone, git no
  longer names the path, and the discard row carries the entry count.
- AC3 (the safety half): an untracked file, a modified tracked file, an unknown ignored name
  (`.env`), and `.engine/` (a card's linked worktree of this repository, never regenerable) all
  still reject with the preservation refusal AND the directory still exists afterwards.

`git worktree remove` runs here WITHOUT --force (the defensive door forwards `force: false`), so the
load-bearing external fact - git's own dirtiness check treats ignored-only content as removable - is
measured, not assumed. The AC3 tracked-dirt control is the same fact read from the other side: had
this change smuggled --force in, git would have deleted the dirty tree instead of refusing.
*/
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeWorktreeRemovalContent, removeWorktree, RemovalReason } from "../worktree/worktree-backend.js";

const cleanupPaths: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/**
 * A bounded fixture root holding one repository whose integration branch (`main`) already contains
 * one merged task branch, plus a linked worktree on that branch carrying ONLY the two Python
 * families as ignored content. `.engine/` and `.env` are listed in the fixture .gitignore up front
 * so the AC3 control tests can create them and have porcelain report them as `!!` rows; the base
 * fixture does not create them, so the release case's porcelain is exactly the two family rows.
 */
function createFixture(): { rootDir: string; worktreePath: string; worktreeRealPath: string } {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "rufu-1276-"));
  cleanupPaths.push(fixtureRoot);
  const rootDir = join(fixtureRoot, "repo");
  mkdirSync(rootDir);
  git(rootDir, ["init", "-b", "main"]);
  git(rootDir, ["config", "user.name", "Fusion Test"]);
  git(rootDir, ["config", "user.email", "fusion-test@example.com"]);
  writeFileSync(join(rootDir, ".gitignore"), "*.egg-info/\n.ruff_cache/\n.engine/\n.env\n");
  git(rootDir, ["add", ".gitignore"]);
  git(rootDir, ["commit", "-m", "base"]);

  const worktreePath = join(fixtureRoot, "worktrees", "rufu-1276-fixture");
  git(rootDir, ["worktree", "add", "-b", "fusion/rufu-1276-fixture", worktreePath]);
  writeFileSync(join(worktreePath, "task.txt"), "task work\n");
  git(worktreePath, ["add", "task.txt"]);
  git(worktreePath, ["commit", "-m", "task work"]);
  // --no-ff so the task branch tip becomes an ancestor of main (this repo lands by squash in
  // production, where ancestry is never a delivery test; the fixture makes the ancestor fact valid).
  git(rootDir, ["merge", "--no-ff", "-m", "merge task branch", "fusion/rufu-1276-fixture"]);
  expect(git(rootDir, ["rev-list", "--count", "main..fusion/rufu-1276-fixture"])).toBe("0");

  mkdirSync(join(worktreePath, "stashai.egg-info"));
  writeFileSync(join(worktreePath, "stashai.egg-info", "PKG-INFO"), "Metadata-Version: 2.1\n");
  mkdirSync(join(worktreePath, ".ruff_cache"));
  writeFileSync(join(worktreePath, ".ruff_cache", "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");

  // Capture the realpath BEFORE any removal: after release the directory is gone and realpathSync
  // would throw ENOENT, which would report a fixture bug as a product failure.
  return { rootDir, worktreePath, worktreeRealPath: realpathSync(worktreePath) };
}

afterEach(() => {
  while (cleanupPaths.length > 0) {
    rmSync(cleanupPaths.pop()!, { recursive: true, force: true });
  }
});

function defensiveRemoval(rootDir: string, worktreePath: string, audit: { git: ReturnType<typeof vi.fn> }) {
  return removeWorktree({
    rootDir,
    worktreePath,
    settings: {},
    reason: RemovalReason.PoolPrune,
    taskId: "RUFU-1276",
    audit: audit as any,
  });
}

describe("regenerable-ignored Python families release through the public removal door", () => {
  it("releases a merged worktree holding only egg-info and ruff cache content", async () => {
    const { rootDir, worktreePath, worktreeRealPath } = createFixture();

    // The fixture's porcelain is exactly the two ignored family rows - anything else dirty would
    // prove nothing. The probe (not just the pure classifier) must return the widened class.
    await expect(probeWorktreeRemovalContent(worktreePath)).resolves.toMatchObject({
      classification: "regenerable-ignored",
      entryCount: 2,
      uncommittedPaths: [],
      modifiedCount: 0,
      untrackedCount: 0,
      status: "classified",
    });

    const audit = { git: vi.fn().mockResolvedValue(undefined) };
    await expect(defensiveRemoval(rootDir, worktreePath, audit)).resolves.toMatchObject({ removed: true });

    expect(existsSync(worktreePath)).toBe(false);
    expect(git(rootDir, ["worktree", "list", "--porcelain"])).not.toContain(worktreeRealPath);
    expect(audit.git).toHaveBeenCalledWith({
      type: "worktree:removal-discarded-regenerable-content",
      target: worktreePath,
      metadata: { taskId: "RUFU-1276", reason: RemovalReason.PoolPrune, entryCount: 2 },
    });
    expect(audit.git).not.toHaveBeenCalledWith(expect.objectContaining({ type: "worktree:removal-preserved" }));
  });

  it("still refuses when an untracked file joins the regenerable ignored content (AC3)", async () => {
    const { rootDir, worktreePath } = createFixture();
    writeFileSync(join(worktreePath, "wip.txt"), "work in progress\n");

    const audit = { git: vi.fn().mockResolvedValue(undefined) };
    await expect(defensiveRemoval(rootDir, worktreePath, audit)).rejects.toThrow(/uncommitted or ignored content present/);
    expect(existsSync(worktreePath)).toBe(true);
    expect(existsSync(join(worktreePath, "wip.txt"))).toBe(true);
  });

  it("still refuses when a tracked file was modified (AC3; also proves no --force was smuggled in)", async () => {
    const { rootDir, worktreePath } = createFixture();
    writeFileSync(join(worktreePath, "task.txt"), "edited task work\n");

    const audit = { git: vi.fn().mockResolvedValue(undefined) };
    await expect(defensiveRemoval(rootDir, worktreePath, audit)).rejects.toThrow(/uncommitted or ignored content present/);
    expect(existsSync(worktreePath)).toBe(true);
    // With --force, git would have deleted this dirty tree; the refusal IS the no-force proof.
    expect(audit.git).not.toHaveBeenCalledWith(expect.objectContaining({ type: "worktree:removal-discarded-regenerable-content" }));
  });

  it("still refuses an unknown ignored name (.env) beside the regenerable families", async () => {
    const { rootDir, worktreePath } = createFixture();
    writeFileSync(join(worktreePath, ".env"), "LOCAL_VALUE=1\n");

    const audit = { git: vi.fn().mockResolvedValue(undefined) };
    await expect(defensiveRemoval(rootDir, worktreePath, audit)).rejects.toThrow(/uncommitted or ignored content present/);
    expect(existsSync(worktreePath)).toBe(true);
    expect(existsSync(join(worktreePath, ".env"))).toBe(true);
  });

  it("still refuses a card's nested engine checkout (.engine/), which is never regenerable", async () => {
    const { rootDir, worktreePath } = createFixture();
    mkdirSync(join(worktreePath, ".engine"));
    writeFileSync(join(worktreePath, ".engine", "marker.txt"), "linked worktree content\n");

    const audit = { git: vi.fn().mockResolvedValue(undefined) };
    await expect(defensiveRemoval(rootDir, worktreePath, audit)).rejects.toThrow(/uncommitted or ignored content present/);
    expect(existsSync(worktreePath)).toBe(true);
    expect(existsSync(join(worktreePath, ".engine", "marker.txt"))).toBe(true);
  });
});