/*
FNXC:WorkspaceRootMember 2026-09-28-08:41 (RUFU-390):
A workspace member is configured as a path RELATIVE TO THE WORKSPACE ROOT
(`.fusion/workspace.json` → `repos[]`), and every acquisition joins it onto that root. Nothing
checked that the joined directory is a repository OF ITS OWN. A member directory that merely sits
inside the root repository — an engine scratch directory, a stale clone remnant, a directory with
the root repo's own name — passes every existing git probe because `git rev-parse` WALKS UP to the
parent repository and answers happily: measured on the saneca board, `git -C <root>/saneca
rev-parse --show-toplevel` returned `<root>` itself.

The consequence is fatal and silent: the acquisition then asks that SAME repository for a linked
worktree on branch `fusion/<id>` — the branch the task already occupies in its own worktree — and
git refuses with `Branch fusion/<id> is already checked out at <path>`. One branch, one worktree;
the member can never be created. Measured on one board in one 4-hour window: 42 cards carry
`Workspace repository preparation failed for saneca during acquire`, 26 of them sit `in-review`
with a verdict-less Code Review row plus an `in-review-stall-deadlock` park, and the project made
one lifecycle move per 40 minutes. Every lane that touches the workspace (execution, code review,
post-merge verification, landing) fails at the same line, so no per-lane recovery can help.

These two probes make the distinction observable: whether the member directory is its own
repository root, and which registered worktree (if any) already holds the task's branch.

FNXC:WorkspaceRootMember 2026-12-10-23:40 (RUFU-568):
The toplevel-only probe above cannot see submodule members. A workspace member named after a real
submodule of the root repository keeps its OWN registry once the submodule is initialized (the
claim registered at the primary checkout's submodule path answers `git worktree list` run inside
the submodule, not inside the root), and resolves THROUGH the parent when it is not initialized —
its `--git-common-dir` then equals the root's. Both shapes fell through to `git worktree add`,
git refused with "Branch ... is already checked out at <submodule path>", and the saneca evidence
(SANE-480) shows the refused claim carrying 22 task-attributed commits: a lane, not a phantom.
The common-dir probe below plus the gitdir-pointer discriminator make both shapes observable so
acquisition can repoint the member entry instead of refusing.
*/
import { exec } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { getWorktreeBranchMap } from "../executor/worktree-registry-helpers.js";

const execAsync = promisify(exec);

/** How a configured workspace member relates to the workspace root repository. */
export type WorkspaceRootMembership =
  /** The member directory is its own git repository — the ordinary case. */
  | { kind: "own-repository" }
  /** The member directory resolves to the workspace root repository itself (git walked up). */
  | { kind: "workspace-root-repository"; toplevel: string; gitCommonDir: string | undefined; sharesRootCommonDir: boolean }
  /**
   * The member is a submodule (or other gitdir-pointer repository) with its own toplevel inside
   * the root: a live lane claim can be registered in the registry git resolves it through — the
   * submodule's own when initialized, the parent's when it resolves through it.
   */
  | { kind: "member-repository"; toplevel: string; gitCommonDir: string | undefined; sharesRootCommonDir: boolean }
  /** Git could not answer (unborn repo, spawn failure); never rewrite anything on this answer. */
  | { kind: "unknown" };

/** Canonical path, falling back to the raw value when the filesystem cannot resolve it. */
async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/**
 * Absolute, canonical git common-dir of the repository `dir` resolves to, or `undefined` when git
 * cannot answer (fail closed). Tries `--path-format=absolute` first and falls back to resolving a
 * plain `--git-common-dir` answer against `dir`, because older git prints the repo-relative form.
 */
async function resolveGitCommonDir(dir: string, timeout: number): Promise<string | undefined> {
  for (const command of [
    "git rev-parse --path-format=absolute --git-common-dir",
    "git rev-parse --git-common-dir",
  ]) {
    try {
      const { stdout } = await execAsync(command, { cwd: dir, encoding: "utf-8", timeout });
      const commonDir = stdout.trim();
      if (!commonDir) continue;
      return await canonical(isAbsolute(commonDir) ? commonDir : join(dir, commonDir));
    } catch {
      // Older git lacks --path-format=absolute; the next form answers (or both fail closed).
    }
  }
  return undefined;
}

/**
 * True when `<dir>/.git` is a gitdir POINTER FILE — the structural signature of a submodule or a
 * linked worktree, as opposed to a plain nested clone (whose `.git` is a directory). Only the
 * pointer shape can carry a lane claim in a registry this probe does not own, so it is the
 * discriminator between `member-repository` and the untouched `own-repository` behavior.
 */
async function hasGitdirPointerFile(dir: string): Promise<boolean> {
  try {
    const stats = await lstat(join(dir, ".git"));
    return stats.isFile();
  } catch {
    return false;
  }
}

/**
 * Classify one configured workspace member against the workspace root repository.
 *
 * Fail-closed to `"unknown"`: an unreadable answer must never be read as "this member is the root
 * repository", because that answer authorizes rewriting the member's persisted worktree path.
 */
export async function resolveWorkspaceRootMembership(
  repoAbsPath: string,
  workspaceRootDir: string,
  timeout = 20_000,
): Promise<WorkspaceRootMembership> {
  try {
    const { stdout } = await execAsync("git rev-parse --show-toplevel", {
      cwd: repoAbsPath,
      encoding: "utf-8",
      timeout,
    });
    const toplevel = stdout.trim();
    if (!toplevel) return { kind: "unknown" };
    const toplevelCanonical = await canonical(toplevel);
    const rootCanonical = await canonical(workspaceRootDir);
    if (toplevelCanonical === rootCanonical) {
      // An uninitialized submodule (or a plain directory) resolves through the parent: its
      // common-dir IS the root's, so the parent's registry answers any holder lookup.
      const gitCommonDir = await resolveGitCommonDir(repoAbsPath, timeout);
      const rootCommonDir = await resolveGitCommonDir(workspaceRootDir, timeout);
      return {
        kind: "workspace-root-repository",
        toplevel,
        gitCommonDir,
        sharesRootCommonDir: gitCommonDir !== undefined && gitCommonDir === rootCommonDir,
      };
    }
    if (await hasGitdirPointerFile(repoAbsPath)) {
      const [gitCommonDir, rootCommonDir] = await Promise.all([
        resolveGitCommonDir(repoAbsPath, timeout),
        resolveGitCommonDir(workspaceRootDir, timeout),
      ]);
      return {
        kind: "member-repository",
        toplevel,
        gitCommonDir,
        sharesRootCommonDir: gitCommonDir !== undefined && gitCommonDir === rootCommonDir,
      };
    }
    return { kind: "own-repository" };
  } catch {
    return { kind: "unknown" };
  }
}

/**
 * Path of the registered worktree in `rootRepoDir` that already has `branch` checked out, or
 * `undefined` when no worktree holds it (or the list cannot be read).
 */
export async function findWorktreeHoldingBranch(rootRepoDir: string, branch: string): Promise<string | undefined> {
  if (!branch) return undefined;
  try {
    return (await getWorktreeBranchMap(rootRepoDir)).get(branch);
  } catch {
    return undefined;
  }
}
