/*
FNXC:WorkspaceMemberIdentity 2026-11-12-03:17 (RUFU-379):
This fixture is the ONLY surviving substrate for a gitlink-shaped workspace member, and it exists
because the natural reproducer is gone. The production project that exposed the defect (a workspace
root that was a git SUPERPROJECT with submodule members) was restructured on 2026-10-03 into three
ordinary sibling clones, so no live machine exercises this shape any more. It is still admitted with
zero code: `detectWorkspaceRepos` scans only the direct children of the workspace root and never
classifies the root itself, and nothing anywhere under the engine or core source trees reads
`.gitmodules` (re-measured: 0 hits). A future project shaped like the old one therefore lands exactly
on the defect this fixture exists to prove, which is why shipping the fix without this fixture would
ship an unverified change.

Why it is a separate file rather than an extension of `_workspace-fixture.ts`:
- `_workspace-fixture.ts` encodes the OPPOSITE contract in its own header — "A workspace root is a
  plain directory (NOT a git repo)" — and every existing suite depends on a non-git root so that a
  leaked rootDir git preflight actually fails. Relaxing that file would silently turn those suites
  green for the wrong reason.
- `createRootRepoFixture` in `workspace-root-member-acquire.test.ts` models RUFU-390's PHANTOM member
  (a plain directory inside the root repository). A gitlink member is the sibling shape: the member
  IS its own repository, but its checkout is administered by the enclosing superproject. Measured here
  before writing: an UNINITIALIZED gitlink member answers `rev-parse --show-toplevel` with the
  superproject worktree, i.e. identically to the phantom, so the two shapes are only separable
  through the tree entry mode (160000). Conflating them would route a gitlink member into RUFU-390's
  reuse arm, which is a different card's shipped behaviour.
So the three shapes stay in three files, and each file's own contract stays byte-identical.

How the gitlink is built, and why not `git submodule add`: `submodule add` needs a reachable URL and
is subject to git's file-transport restrictions, which makes the fixture host-dependent. A gitlink is
just a tree entry of mode 160000, so the fixture records one with
`git update-index --add --cacheinfo 160000,<sha>,<path>` plus a hand-written `.gitmodules`, then
materializes the checkout with `submodule update --init`. Verified against real git in Step 0:
`ls-tree` reports mode 160000, `submodule status` reports sync/`+` correctly, and the materialized
member's `.git` is a pointer file into the enclosing superproject's administration
(`<admin>/worktrees/<worktree>/modules/<member>`), which is the shape the defect turns on.
*/
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveWorkspaceConfig } from "@fusion/core";

const hasGitBinary = (() => {
  try {
    execSync("git --version", { stdio: ["pipe", "pipe", "pipe"] });
    return true;
  } catch {
    return false;
  }
})();

/** True when real git is available; every suite built on this fixture must skip otherwise. */
export const hasGit = hasGitBinary;

function run(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

/**
 * git's file transport is refused for submodule cloning by default since the 2021 CVE fix, so every
 * submodule-spawning call carries the explicit allowance. This is a fixture-only escape hatch.
 */
function gitAllowFile(cwd: string, args: string): string {
  return run(cwd, `git -c protocol.file.allow=always ${args}`);
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Repo-local commit identity; the engine's vitest setup isolates the ambient git config. */
function ensureIdentity(repoDir: string): void {
  run(repoDir, "git config user.email test@example.com");
  run(repoDir, "git config user.name Test");
}

/** Tree entry mode recorded for a path (`160000` for a gitlink, `""` when the path is not in the tree). */
export function treeEntryMode(cwd: string, path: string, ref = "HEAD"): string {
  try {
    const line = run(cwd, `git ls-tree ${ref} -- ${JSON.stringify(path)}`);
    return line ? line.split(/\s+/)[0] ?? "" : "";
  } catch {
    return "";
  }
}

export interface WorkspaceGitlinkFixture {
  /** Absolute path of the workspace root, which IS a git superproject repository. */
  rootDir: string;
  /** The configured workspace member, relative to the root. */
  member: string;
  /** Absolute path of the member's source repository (the submodule URL the config advertises). */
  memberSourceDir: string;
  /** Absolute path of the member checkout in the root checkout itself. */
  rootMemberPath: string;
  /** The gitlink sha recorded in the root tree at HEAD. */
  recordedGitlinkSha(): string;
  /**
   * The gitlink recorded in ANY superproject worktree's tree. The task's own worktree is what the
   * acquisition actually reads (`git ls-tree HEAD` in the lane), so a test that moved a lane's gitlink
   * must assert against the lane, not against the root checkout whose tree never moved.
   */
  recordedGitlinkShaAt(worktreeDir: string): string;
  /** HEAD sha of the member checkout found at `dir` (empty when absent/unreadable). */
  memberHeadSha(dir: string): string;
  /** The task's parent worktree directory: `<root>/.fusion/worktrees/<taskId lowercased>`. */
  taskWorktreeDir(taskId: string): string;
  /** The task's member checkout: `<taskWorktreeDir>/<member>` (the persisted `worktreePath`). */
  memberWorktreePath(taskId: string): string;
  /** Run git in an arbitrary directory. */
  git(cwd: string, command: string): string;
  /** Register a nested holder of a different parent dir; returns its path. */
  registerNestedHolder(otherParentTaskId: string, branch: string): string;
  /** Register a holder of the MEMBER repository inside `worktreeDir`; returns its path. */
  registerMemberNestedHolder(worktreeDir: string, holderDirName: string): string;
  /** Registered worktree paths reported by the administration at `cwd`. */
  registrations(cwd: string): string[];
  /** Registered worktree count reported by the administration rooted at `cwd`. */
  worktreeCount(cwd: string): number;
  /** Create the task's parent worktree (a linked worktree of the superproject) on `fusion/<taskId>`. */
  createTaskWorktree(taskId: string): string;
  /** Materialize the member inside `worktreeDir` (the initialized-submodule state). */
  materializeMember(worktreeDir: string): void;
  /** Leave the member directory present but EMPTY (an uninitialized / de-initialized gitlink). */
  dematerializeMember(worktreeDir: string): void;
  /** Break ONLY the member's `.git` pointer, leaving the directory and its files in place. */
  breakMemberGitPointer(worktreeDir: string): void;
  /** Make `git status` fail inside the member checkout without removing the directory. */
  makeMemberStatusFail(worktreeDir: string): void;
  /** Commit inside the member checkout so its HEAD no longer equals the recorded gitlink. */
  advanceMemberCheckout(worktreeDir: string): string;
  /** Move the gitlink recorded in `worktreeDir`'s tree, independently of the member's HEAD. */
  recordGitlink(worktreeDir: string, sha: string): void;
  /** Branch name the member checkout's HEAD is attached to (`""` when unmeasurable). */
  memberHeadBranch(worktreeDir: string): string;
  /** Attach the member checkout's HEAD to `branch`, carrying its working tree with it. */
  attachMemberBranch(worktreeDir: string, branch: string): string;
  /**
   * Move the RECORDED gitlink forward while the member's checked-out HEAD stays behind, which is the
   * one drift direction whose repair is a fast-forward. The new commit is authored inside the member's
   * own object store, where `submodule update` looks for it, so no network transport is involved.
   */
  advanceRecordedGitlinkForward(worktreeDir: string): { from: string; to: string };
  /**
   * State (c): register `branch` in a NESTED administration belonging to a DIFFERENT parent dir —
   * `<otherParent>/<member>` — which is exactly the shape the operator measured on 2026-09-28 when
   * removing the parent worktrees did not clear the refusal.
   */
  registerNestedHolder(otherParentTaskId: string, branch: string): string;
  cleanup(): void;
}

/**
 * Build a real gitlink-shaped workspace: a git superproject root, one real submodule member recorded
 * as a mode-160000 gitlink, and a `.fusion/workspace.json` naming that member.
 */
export async function createWorkspaceGitlinkFixture(
  options: { member?: string; defaultBranch?: string } = {},
): Promise<WorkspaceGitlinkFixture> {
  const member = options.member ?? "lager-2026";
  const defaultBranch = options.defaultBranch ?? "main";
  const baseDir = mkdtempSync(join(tmpdir(), "fusion-gitlink-ws-"));
  const sourceDir = join(baseDir, "member-source");
  const rootDir = join(baseDir, "workspace-root");

  // The member's own repository, which exists independently of the superproject.
  mkdirSync(sourceDir, { recursive: true });
  run(sourceDir, `git init -q -b ${defaultBranch}`);
  run(sourceDir, "git config user.email test@example.com");
  run(sourceDir, "git config user.name Test");
  writeFileSync(join(sourceDir, "README.md"), `# ${member}\n`, "utf-8");
  run(sourceDir, "git add README.md");
  run(sourceDir, "git commit -qm 'member init'");

  // The workspace root: a real git repository that RECORDS the member as a gitlink.
  mkdirSync(rootDir, { recursive: true });
  run(rootDir, `git init -q -b ${defaultBranch}`);
  run(rootDir, "git config user.email test@example.com");
  run(rootDir, "git config user.name Test");
  writeFileSync(join(rootDir, "ROOT.md"), "# superproject\n", "utf-8");
  run(rootDir, "git add ROOT.md");
  run(rootDir, "git commit -qm 'super init'");
  writeFileSync(join(rootDir, ".gitmodules"), `[submodule "${member}"]\n\tpath = ${member}\n\turl = ${member}\n`, "utf-8");
  run(rootDir, "git add .gitmodules");
  const initialSha = run(sourceDir, "git rev-parse HEAD");
  run(rootDir, `git update-index --add --cacheinfo "160000,${initialSha},${member}"`);
  run(rootDir, "git commit -qm 'record gitlink'");
  // The submodule transport must resolve; the source repo lives outside the superproject.
  run(rootDir, `git config submodule.${member}.url ${JSON.stringify(sourceDir)}`);
  // Materialize the member in the ROOT checkout too, so the root is a realistic working copy.
  gitAllowFile(rootDir, `submodule update --init -- ${JSON.stringify(member)}`);

  await saveWorkspaceConfig(rootDir, { repos: [member] });

  /*
  FNXC:WorkspaceMemberIdentity 2026-11-12-03:30 (RUFU-379):
  The HEAD of an UNINITIALIZED gitlink member is unmeasurable, and naive `rev-parse HEAD` answers with
  the SUPERPROJECT's sha anyway because git walks up. Reporting that as the member's HEAD would let the
  fixture lie in exactly the way the production probe did, so the toplevel is proved first and an
  unproven toplevel yields no sha at all. The identity seam under test applies the same rule.
  */
  const memberHeadSha = (dir: string): string => {
    const memberPath = join(dir, member);
    if (!existsSync(memberPath)) return "";
    try {
      if (canonical(run(memberPath, "git rev-parse --show-toplevel")) !== canonical(memberPath)) return "";
      return run(memberPath, "git rev-parse HEAD");
    } catch {
      return "";
    }
  };

  const cleanup = (): void => {
    try {
      rmSync(baseDir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* best-effort temp cleanup */
    }
  };

  return {
    rootDir: canonical(rootDir),
    member,
    memberSourceDir: canonical(sourceDir),
    rootMemberPath: canonical(join(rootDir, member)),
    recordedGitlinkSha: () => {
      const line = run(rootDir, `git ls-tree HEAD -- ${JSON.stringify(member)}`);
      return line ? line.split(/\s+/)[2] ?? "" : "";
    },
    recordedGitlinkShaAt: (worktreeDir: string) => {
      const line = run(worktreeDir, `git ls-tree HEAD -- ${JSON.stringify(member)}`);
      return line ? line.split(/\s+/)[2] ?? "" : "";
    },
    memberHeadSha,
    taskWorktreeDir: (taskId: string) => join(rootDir, ".fusion", "worktrees", taskId.toLowerCase()),
    memberWorktreePath: (taskId: string) => join(rootDir, ".fusion", "worktrees", taskId.toLowerCase(), member),
    git: run,
    worktreeCount: (cwd: string) =>
      run(cwd, "git worktree list --porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length,
    createTaskWorktree: (taskId: string) => {
      const worktreeDir = join(rootDir, ".fusion", "worktrees", taskId.toLowerCase());
      mkdirSync(join(rootDir, ".fusion", "worktrees"), { recursive: true });
      // Absolute target: `git -C <repo> worktree add <relative>` resolves against <repo>, not the caller.
      run(rootDir, `git worktree add -q -b ${JSON.stringify(`fusion/${taskId.toLowerCase()}`)} ${JSON.stringify(worktreeDir)} ${defaultBranch}`);
      return canonical(worktreeDir);
    },
    materializeMember: (worktreeDir: string) => {
      gitAllowFile(worktreeDir, `submodule update --init -- ${JSON.stringify(member)}`);
      // The materialized checkout's administration is the superproject's per-worktree module admin, which
      // inherits no repo-local identity. A later commit inside the member would fail on author identity.
      ensureIdentity(join(worktreeDir, member));
    },
    dematerializeMember: (worktreeDir: string) => {
      const memberPath = join(worktreeDir, member);
      rmSync(memberPath, { recursive: true, force: true });
      mkdirSync(memberPath, { recursive: true });
    },
    breakMemberGitPointer: (worktreeDir: string) => {
      writeFileSync(join(worktreeDir, member, ".git"), "gitdir: ./does-not-exist\n", "utf-8");
    },
    makeMemberStatusFail: (worktreeDir: string) => {
      // Point the member's gitdir link at a directory that exists but is not a git administration.
      const notAnAdmin = join(worktreeDir, "not-a-git-admin");
      mkdirSync(notAnAdmin, { recursive: true });
      writeFileSync(join(worktreeDir, member, ".git"), `gitdir: ${JSON.stringify(notAnAdmin)}\n`, "utf-8");
    },
    advanceMemberCheckout: (worktreeDir: string) => {
      const memberPath = join(worktreeDir, member);
      ensureIdentity(memberPath);
      writeFileSync(join(memberPath, "DRIFT.md"), "the member moved on\n", "utf-8");
      run(memberPath, "git add DRIFT.md");
      run(memberPath, "git commit -qm 'member moves ahead of the recorded gitlink'");
      return run(memberPath, "git rev-parse HEAD");
    },
    recordGitlink: (worktreeDir: string, sha: string) => {
      run(worktreeDir, `git update-index --cacheinfo "160000,${sha},${member}"`);
      run(worktreeDir, "git commit -qm 'move the recorded gitlink'");
    },
    memberHeadBranch: (worktreeDir: string) => {
      try {
        return run(join(worktreeDir, member), "git rev-parse --abbrev-ref HEAD");
      } catch {
        return "";
      }
    },
    /*
    FNXC:WorkspaceMemberIdentity 2026-11-12-04:40 (RUFU-379, code-review P0):
    The shape a task actually reaches: the executor commits inside the member ON ITS WORKING BRANCH.
    A sync would tear that attachment off, so the fixture must be able to state it, and the suite must
    be able to assert it survived.
    */
    attachMemberBranch: (worktreeDir: string, branch: string) => {
      const memberPath = join(worktreeDir, member);
      ensureIdentity(memberPath);
      run(memberPath, `git checkout -q -b ${JSON.stringify(branch)}`);
      return run(memberPath, "git rev-parse HEAD");
    },
    /*
    FNXC:WorkspaceMemberIdentity 2026-11-12-04:28 (RUFU-379, code-review P0):
    The one drift direction whose repair is a fast-forward, built without any network transport: the new
    commit is authored INSIDE the member's own object store (which is where `submodule update` will look
    for it), kept reachable on a named ref, and the checkout is then left detached behind it. Wiring this
    through the submodule URL instead would make the fixture depend on git's file transport, which is
    refused by default, and a refused fetch looks exactly like a broken sync.
    */
    advanceRecordedGitlinkForward: (worktreeDir: string) => {
      const memberPath = join(worktreeDir, member);
      ensureIdentity(memberPath);
      const from = run(memberPath, "git rev-parse HEAD");
      run(memberPath, "git checkout -q -b gitlink-moved-forward");
      run(memberPath, `git commit -q --allow-empty -m ${JSON.stringify("the superproject moved the gitlink forward")}`);
      const to = run(memberPath, "git rev-parse HEAD");
      // Detached, and behind: the state where moving the checkout forward destroys nothing.
      run(memberPath, `git checkout -q --detach ${JSON.stringify(from)}`);
      run(worktreeDir, `git update-index --cacheinfo "160000,${to},${member}"`);
      run(worktreeDir, "git commit -qm 'move the recorded gitlink forward'");
      return { from, to };
    },
    registerNestedHolder: (otherParentTaskId: string, branch: string) => {
      const otherParent = join(rootDir, ".fusion", "worktrees", otherParentTaskId.toLowerCase());
      mkdirSync(otherParent, { recursive: true });
      const nestedPath = join(otherParent, member);
      // A worktree of the SUPERPROJECT nested inside a different parent dir: the holder registration
      // is visible only to the superproject administration, never to the other parent's own prune.
      run(rootDir, `git worktree add -q --detach ${JSON.stringify(nestedPath)} ${branch}`);
      return canonical(nestedPath);
    },
    /*
    FNXC:WorkspaceMemberIdentity 2026-11-12-03:26 (RUFU-379):
    A holder of the MEMBER repository, registered in the member's own per-worktree module
    administration. This is the registration the enclosing superproject cannot see, so it is what makes
    "a release must visit every owning store" a testable claim instead of an assertion about intent.
    */
    registerMemberNestedHolder: (worktreeDir: string, holderDirName: string) => {
      const memberPath = join(worktreeDir, member);
      const holderPath = join(memberPath, holderDirName);
      run(memberPath, `git worktree add -q --detach ${JSON.stringify(holderPath)} HEAD`);
      return canonical(holderPath);
    },
    /** Registered worktree paths reported by the administration at `cwd`. */
    registrations(cwd: string): string[] {
      return run(cwd, "git worktree list --porcelain")
        .split("\n")
        .filter((line) => line.startsWith("worktree "))
        .map((line) => canonical(line.slice("worktree ".length)));
    },
    cleanup,
  };
}

/** Read a fixture file, for assertions that a checkout really carries content. */
export function readIfExists(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}
