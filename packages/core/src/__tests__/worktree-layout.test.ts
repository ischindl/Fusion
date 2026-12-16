import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertWorkspaceRepoRelPath,
  classifySupersededWorktreeRegistration,
  classifyWorkspaceMemberWorktreePath,
  classifyWorkspaceWorktreeTeardownPath,
  isStrictDescendantPath,
  resolveLegacyWorktreesDirLayout,
  resolveWorktreesDirCandidates,
  resolveWorktreesDirLayout,
  resolveWorkspaceRepoWorktreePath,
  resolveWorkspaceTaskWorktreeDir,
  isLegacyWorkspaceWorktreeLayout,
  sanitizePathSegment,
  workspaceRepoSegment,
  workspaceWorktreeGroupSegment,
} from "../tasks/worktree-layout.js";
import * as indexBarrel from "../index.js";
import * as indexGateBarrel from "../index.gate.js";

describe("workspace worktree layout", () => {
  /*
  FNXC:Worktrees 2026-09-04-04:42:
  Layout fixtures compare path strings only. Build them under mkdtemp so ThreatCrush does not treat literal /tmp and /var/tmp names as CWE-377 predictable temp files.
  */
  let tmpRoot: string;
  let workspace: string;
  let repoRoot: string;
  let treesRoot: string;
  let unsafeRoot: string;
  let emojiRoot: string;
  let altSafeRootA: string;
  let altSafeRootB: string;
  let context: { workspaceRootDir: string; repoRelPath: string };

  beforeAll(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "wt-layout-"));
    workspace = join(tmpRoot, "PRD-1234-my-slug");
    repoRoot = join(tmpRoot, "repo");
    treesRoot = join(tmpRoot, "trees");
    unsafeRoot = join(tmpRoot, "PRD-1234 My Slug");
    emojiRoot = join(tmpRoot, "🧪");
    altSafeRootA = join(tmpRoot, "a", "PRD-1234-my-slug");
    altSafeRootB = join(tmpRoot, "b", "PRD-1234-my-slug");
    context = { workspaceRootDir: workspace, repoRelPath: "api" };
  });

  afterAll(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("defaults singular and workspace repositories under .fusion/worktrees", () => {
    expect(resolveWorktreesDirLayout(repoRoot, undefined)).toBe(join(repoRoot, ".fusion", "worktrees"));
    expect(resolveWorktreesDirLayout(join(workspace, "api"), undefined, context)).toBe(join(workspace, "api", ".fusion", "worktrees"));
    expect(resolveWorkspaceTaskWorktreeDir(repoRoot, undefined, "FN-1")).toBe(join(repoRoot, ".fusion", "worktrees", "fn-1"));
  });

  it("resolves configured roots once at the workspace and groups repositories", () => {
    expect(resolveWorktreesDirLayout(join(workspace, "api"), { worktreesDir: "../trees/{repo}" } as any, context))
      .toBe(resolve(workspace, "../trees/PRD-1234-my-slug/PRD-1234-my-slug/api"));
    expect(resolveWorktreesDirLayout(join(workspace, "api"), { worktreesDir: treesRoot } as any, context))
      .toBe(join(treesRoot, "PRD-1234-my-slug", "api"));
    expect(resolveWorktreesDirLayout(join(workspace, "api"), { worktreesDir: "~/.trees" } as any, context))
      .toBe(join(homedir(), ".trees/PRD-1234-my-slug/api"));
  });

  it("preserves safe workspace names and hashes unsafe names deterministically", () => {
    expect(workspaceWorktreeGroupSegment(workspace)).toBe("PRD-1234-my-slug");
    expect(workspaceWorktreeGroupSegment(unsafeRoot)).toBe(`PRD-1234-My-Slug-${createHash("sha256").update(resolve(unsafeRoot)).digest("hex").slice(0, 8)}`);
    expect(workspaceWorktreeGroupSegment(emojiRoot)).toMatch(/^workspace-[a-f0-9]{8}$/);
    expect(workspaceWorktreeGroupSegment(altSafeRootA)).toBe(workspaceWorktreeGroupSegment(altSafeRootB));
  });

  it("separates nested repository paths from lossy flattened names", () => {
    expect(workspaceRepoSegment("group/api")).toMatch(/^group-api-[a-f0-9]{8}$/);
    expect(workspaceRepoSegment("group/api")).not.toBe(workspaceRepoSegment("group-api"));
    expect(workspaceRepoSegment("group\\api")).toBe(workspaceRepoSegment("group/api"));
  });

  it("returns configured or primary-plus-legacy root candidates", () => {
    expect(resolveWorktreesDirCandidates(repoRoot, { worktreesDir: "trees" } as any)).toEqual([join(repoRoot, "trees")]);
    expect(resolveWorktreesDirCandidates(repoRoot, undefined)).toEqual([
      join(repoRoot, ".fusion", "worktrees"),
      resolveLegacyWorktreesDirLayout(repoRoot),
    ]);
  });

  it("accepts only strict descendant paths", () => {
    const worktrees = join(repoRoot, ".fusion", "worktrees");
    expect(isStrictDescendantPath(worktrees, join(worktrees, "fn-1"))).toBe(true);
    expect(isStrictDescendantPath(worktrees, worktrees)).toBe(false);
    expect(isStrictDescendantPath(worktrees, join(repoRoot, ".fusion", "worktrees-sibling", "fn-1"))).toBe(false);
    expect(isStrictDescendantPath(worktrees, join(worktrees, "..", "outside"))).toBe(false);
  });

  it("resolves one task directory with repository-relative children", () => {
    const defaultTaskDir = resolveWorkspaceTaskWorktreeDir(workspace, undefined, "FN-158");
    expect(defaultTaskDir).toBe(join(workspace, ".fusion", "worktrees", "fn-158"));
    expect(resolveWorkspaceRepoWorktreePath(defaultTaskDir, "apps/web")).toBe(join(defaultTaskDir, "apps", "web"));

    const configuredTaskDir = resolveWorkspaceTaskWorktreeDir(workspace, { worktreesDir: treesRoot } as any, "FN-158");
    expect(configuredTaskDir).toBe(join(treesRoot, "PRD-1234-my-slug", "fn-158"));
    expect(() => resolveWorkspaceRepoWorktreePath(defaultTaskDir, "../outside")).toThrow();
  });

  it("distinguishes persisted legacy repository worktrees from task-directory children", () => {
    const taskDir = resolveWorkspaceTaskWorktreeDir(workspace, undefined, "FN-158");
    expect(isLegacyWorkspaceWorktreeLayout({
      workspaceWorktrees: { api: { worktreePath: join(taskDir, "api") } },
    }, taskDir)).toBe(false);
    /*
    FNXC:WorkspaceRootMember 2026-11-13-00:20 (RUFU-561):
    The RUFU-390 root-member reuse shape: a workspace whose root is itself a Git repository has its
    member entry repointed at the task directory, because that directory IS the root repository's own
    task worktree and one branch can live in exactly one worktree. Reading that equality as legacy
    layout is what stranded the saneca cards: the whole task then resolved every later member from a
    member-local path and returned a member checkout as the session root.
    */
    expect(isLegacyWorkspaceWorktreeLayout({
      workspaceWorktrees: { saneca: { worktreePath: taskDir } },
    }, taskDir)).toBe(false);
    // The same directory spelled differently is still the same fact.
    expect(isLegacyWorkspaceWorktreeLayout({
      workspaceWorktrees: { saneca: { worktreePath: join(taskDir, ".") } },
    }, taskDir)).toBe(false);
    expect(isLegacyWorkspaceWorktreeLayout({
      workspaceWorktrees: { api: { worktreePath: join(workspace, "api", ".worktrees", "fn-158") } },
    }, taskDir)).toBe(true);
    expect(isLegacyWorkspaceWorktreeLayout({
      workspaceWorktrees: {
        api: { worktreePath: join(taskDir, "api") },
        web: { worktreePath: join(workspace, "web", ".worktrees", "fn-158") },
      },
    }, taskDir)).toBe(true);
    // A reused root member beside a genuinely legacy entry still reads as legacy layout.
    expect(isLegacyWorkspaceWorktreeLayout({
      workspaceWorktrees: {
        saneca: { worktreePath: taskDir },
        web: { worktreePath: join(workspace, "web", ".fusion", "worktrees", "fn-158") },
      },
    }, taskDir)).toBe(true);
    // An entry that escapes the task directory upward stays legacy.
    expect(isLegacyWorkspaceWorktreeLayout({
      workspaceWorktrees: { api: { worktreePath: join(taskDir, "..", "api") } },
    }, taskDir)).toBe(true);
    // Entries with no persisted path are not evidence either way.
    expect(isLegacyWorkspaceWorktreeLayout({ workspaceWorktrees: { api: {} } }, taskDir)).toBe(false);
    expect(isLegacyWorkspaceWorktreeLayout({}, taskDir)).toBe(false);
  });

  it("sanitizes and rejects escaping paths", () => {
    expect(sanitizePathSegment(".. A/ß ..")).toBe("A");
    for (const path of ["../api", "/api", "..", ""]) expect(() => assertWorkspaceRepoRelPath(path)).toThrow();
  });

  /*
  FNXC:WorkspaceTeardownPath 2026-11-27-19:40 (RUFU-537):
  The five verdicts one persisted path can receive, asserted across the existence combinations that decide
  them rather than across the single reported case. The classifier is the ONLY thing standing between a
  pointer stored under a superseded project root and `git worktree remove --force`, and every one of its
  branches is a different answer to "may this directory be deleted": the reported symptom (`central.projects.path`
  moved, terminal cards kept absolute paths into the OLD root) reaches it with three of the five shapes
  depending on what still exists on disk, and a repro-only test would leave the other two unguarded.

  Asserted as a pure function on stated facts, with no `fs` in the module under test, because a classifier
  that stats the disk cannot be driven through the combinations that decide it — and the destructive caller
  must be able to name every input it acted on.
  */
  describe("classifyWorkspaceWorktreeTeardownPath", () => {
    const root = "/srv/projects/app";
    const repoRoot = "/srv/projects/app/apps/api";
    const staleRoot = "/home/old/projects/app";
    const staleMember = "/home/old/projects/app/apps/api/.wt/FN-0001/apps/api";
    const derived = "/srv/projects/app/.fusion/worktrees/fn-0001/apps/api";

    const facts = (over: Partial<Parameters<typeof classifyWorkspaceWorktreeTeardownPath>[0]>) => ({
      persistedPath: staleMember,
      rootDir: root,
      repoRootDir: repoRoot,
      repoRootExists: true,
      persistedExists: false,
      derived: [{ path: derived, exists: false }],
      ...over,
    });

    it("returns in-root for a path inside the current root, unchanged teardown behaviour", () => {
      expect(classifyWorkspaceWorktreeTeardownPath(facts({
        persistedPath: derived,
        persistedExists: true,
      }))).toEqual({ state: "in-root" });
    });

    it("re-anchors a stale path onto the checkout the current root derives", () => {
      expect(classifyWorkspaceWorktreeTeardownPath(facts({
        persistedExists: false,
        derived: [{ path: derived, exists: true }],
      }))).toEqual({ state: "re-anchor", anchorPath: derived });
    });

    it("takes the first existing candidate when a member has more than one legitimate spelling", () => {
      /*
      RUFU-390's root-member reuse repoints an entry at the registered worktree already holding the branch,
      so a member path legitimately has two spellings. A classifier handed one path re-invents the false
      "already checked out" conflict that fix removed, so it must accept a SET and pick in priority order.
      */
      const acquiredElsewhere = "/srv/projects/app/.fusion/worktrees/holding/apps/api";
      expect(classifyWorkspaceWorktreeTeardownPath(facts({
        derived: [
          { path: "/srv/projects/app/.fusion/worktrees/fn-0001/apps/api", exists: false },
          { path: acquiredElsewhere, exists: true },
        ],
      }))).toEqual({ state: "re-anchor", anchorPath: acquiredElsewhere });
    });

    it("retires a pointer whose directory is gone and whose root derives nothing in its place", () => {
      /* Nothing is deleted to reach this verdict: the directory was already gone, and the pointer is metadata. */
      expect(classifyWorkspaceWorktreeTeardownPath(facts({ persistedExists: false }))).toEqual({ state: "retire-unregistered" });
    });

    it("refuses a directory that still exists outside the current root", () => {
      /*
      The same shape as the retire case, decided by ONE fact — the directory exists. Deleting content that
      lives under a root the project no longer claims is not this sweep's authority (FN-9233 forbids deleting
      unproven content; a superseded root is exactly unproven), so the two verdicts may not be merged into
      "path not found, clean it up".
      */
      expect(classifyWorkspaceWorktreeTeardownPath(facts({ persistedExists: true }))).toEqual({ state: "out-of-root-existing" });
    });

    it("reports the missing clone as its own parkable cause, before any other fact is consulted", () => {
      /*
      No `git worktree` command can run at a cwd that does not exist, so this is neither a teardown failure
      nor something the other facts can answer. Every other fact is set to its most actionable value here to
      prove the ordering: a classifier that checked the path first would call this a re-anchor and then fail
      a git call in a directory that is not there.
      */
      expect(classifyWorkspaceWorktreeTeardownPath(facts({
        repoRootExists: false,
        persistedExists: true,
        derived: [{ path: derived, exists: true }],
      }))).toEqual({ state: "repo-root-missing" });
    });

    it("never re-anchors onto a shared repository, only refusing rather than deleting it", () => {
      /*
      A workspace root IS a repository and `join(root, repoRel)` is a member's SOURCE checkout, not a task
      checkout; under RUFU-390's root-member reuse the two collapse to one directory. If either could be an
      anchor, a pointer repair would end in `git worktree remove --force` against the user's own clone. Both
      exclusions therefore have to hold even when the candidate exists and is inside the root.
      */
      expect(classifyWorkspaceWorktreeTeardownPath(facts({
        persistedExists: true,
        derived: [{ path: root, exists: true }],
      }))).toEqual({ state: "out-of-root-existing" });
      expect(classifyWorkspaceWorktreeTeardownPath(facts({
        persistedExists: true,
        derived: [{ path: repoRoot, exists: true }],
      }))).toEqual({ state: "out-of-root-existing" });
      /* A misconfigured worktreesDir pointing outside the current root is no anchor either. */
      expect(classifyWorkspaceWorktreeTeardownPath(facts({
        persistedExists: true,
        derived: [{ path: "/elsewhere/fn-0001/apps/api", exists: true }],
      }))).toEqual({ state: "out-of-root-existing" });
    });

    it("does not treat the workspace root itself as in-root, so the root is never a teardown target", () => {
      expect(classifyWorkspaceWorktreeTeardownPath(facts({
        persistedPath: root,
        persistedExists: true,
      }))).toEqual({ state: "out-of-root-existing" });
    });

    it("classifies the root-member shape with no candidate as a retirement rather than a deletion", () => {
      /*
      RUFU-390 root-member whose recorded path (the OLD root) is gone: the derived member candidate is the root
      itself, which the classifier refuses as an anchor, and the directory does not exist — so the pointer is
      retired by metadata and no git command is possible or needed.
      */
      expect(classifyWorkspaceWorktreeTeardownPath(facts({
        repoRootDir: root,
        persistedPath: staleRoot,
        persistedExists: false,
        derived: [{ path: root, exists: true }],
      }))).toEqual({ state: "retire-unregistered" });
    });
  });

  /*
  FNXC:WorkspacePathMigration 2026-12-12-22:44 (RUFU-569):
  The member-path decision is the ONE consumed form of the teardown classifier at the call sites that
  repair a migrated project root. These tests pin the consumption contract on REAL directories (the
  decision reads existence from disk): what counts as stale, what stays in-root, that a missing member
  clone is its own class and never a repair, and that an absent persisted path is "never acquired"
  rather than stale. The classifier's own ladder stays pinned by the suite above, unchanged.
  */
  describe("classifyWorkspaceMemberWorktreePath", () => {
    let migrationRoot: string;
    let oldRoot: string;
    let workspaceRoot: string;
    let oldMemberCheckout: string;
    let newMemberClone: string;
    let linkedWorkspaceRoot: string;

    beforeAll(() => {
      migrationRoot = mkdtempSync(join(tmpRoot, "migration-"));
      oldRoot = join(migrationRoot, "old-project");
      workspaceRoot = join(migrationRoot, "new-project");
      oldMemberCheckout = join(oldRoot, ".fusion", "worktrees", "fn-900", "api");
      newMemberClone = join(workspaceRoot, "api");
      mkdirSync(oldMemberCheckout, { recursive: true });
      mkdirSync(newMemberClone, { recursive: true });
      mkdirSync(join(workspaceRoot, ".fusion"), { recursive: true });
      linkedWorkspaceRoot = join(migrationRoot, "linked-workspace");
      symlinkSync(workspaceRoot, linkedWorkspaceRoot);
    });

    const decide = (over: Partial<Parameters<typeof classifyWorkspaceMemberWorktreePath>[0]>) =>
      classifyWorkspaceMemberWorktreePath({
        rootDir: workspaceRoot,
        taskId: "FN-900",
        repoRelPath: "api",
        persistedPath: undefined,
        ...over,
      });

    it("treats a missing or empty persisted path as never acquired, never stale", () => {
      expect(decide({ persistedPath: undefined })).toBeUndefined();
      expect(decide({ persistedPath: "" })).toBeUndefined();
      expect(decide({ persistedPath: "   " })).toBeUndefined();
    });

    it("keeps an in-root derived checkout unchanged", () => {
      const derived = join(workspaceRoot, ".fusion", "worktrees", "fn-901", "api");
      mkdirSync(derived, { recursive: true });
      const decision = decide({ taskId: "FN-901", persistedPath: derived });
      expect(decision?.inRoot).toBe(true);
      expect(decision?.stale).toBe(false);
      expect(decision?.verdict.state).toBe("in-root");
    });

    it("keeps a genuine pre-group checkout that escapes the task directory but stays in the root", () => {
      const preGroup = join(workspaceRoot, "positional", "api");
      mkdirSync(preGroup, { recursive: true });
      const decision = decide({ taskId: "FN-902", persistedPath: preGroup });
      expect(decision?.inRoot).toBe(true);
      expect(decision?.stale).toBe(false);
    });

    it("resolves a symlinked workspace root so a good path never reads as stale", () => {
      const derived = join(linkedWorkspaceRoot, ".fusion", "worktrees", "fn-903", "api");
      mkdirSync(derived, { recursive: true });
      // The persisted path arrives through the symlink; the decision canonicalizes both sides.
      const decision = decide({ taskId: "FN-903", persistedPath: join(linkedWorkspaceRoot, ".fusion", "worktrees", "fn-903", "api") });
      expect(decision?.inRoot).toBe(true);
      expect(decision?.stale).toBe(false);
      expect(decision?.verdict.state).toBe("in-root");
    });

    it("names an existing path under the OLD root as stale and repairable, not a checkout", () => {
      const decision = decide({ taskId: "FN-904", persistedPath: oldMemberCheckout });
      expect(decision?.stale).toBe(true);
      expect(decision?.inRoot).toBe(false);
      expect(decision?.verdict.state).toBe("out-of-root-existing");
    });

    it("re-anchors when the current root already derives a real checkout", () => {
      const derived = join(workspaceRoot, ".fusion", "worktrees", "fn-905", "api");
      mkdirSync(derived, { recursive: true });
      const decision = decide({ taskId: "FN-905", persistedPath: oldMemberCheckout });
      expect(decision?.stale).toBe(true);
      expect(decision?.verdict.state).toBe("re-anchor");
      expect(decision?.verdict.anchorPath).toBe(realpathSync(derived));
    });

    it("decides a gone old-root directory to retire-unregistered, still stale and repairable", () => {
      const gone = join(oldRoot, "gone", "api");
      const decision = decide({ taskId: "FN-906", persistedPath: gone });
      expect(decision?.stale).toBe(true);
      expect(decision?.verdict.state).toBe("retire-unregistered");
    });

    it("decides an absolute or `..` escape that resolves outside the root to out-of-root-existing", () => {
      const escapeTarget = join(oldRoot, "api");
      mkdirSync(escapeTarget, { recursive: true });
      // An absolute path through the old root, and a `..` spelling that walks out of the current root.
      expect(decide({ taskId: "FN-907", persistedPath: escapeTarget })?.verdict.state).toBe("out-of-root-existing");
      expect(decide({ taskId: "FN-908", persistedPath: join(workspaceRoot, "..", "old-project", "api") })?.verdict.state).toBe("out-of-root-existing");
    });

    it("lets repo-root-missing win first and never manufactures a repair", () => {
      /*
      RUFU-379's acquire loop is the reason: a member clone absent under the CURRENT root is RUFU-567's
      class, so the decision must not read it as repairable-by-acquisition even when the persisted path
      sits outside the root and exists.
      */
      const decision = classifyWorkspaceMemberWorktreePath({
        rootDir: join(migrationRoot, "no-clone-project"),
        taskId: "FN-900",
        repoRelPath: "api",
        persistedPath: oldMemberCheckout,
      });
      expect(decision?.verdict.state).toBe("repo-root-missing");
      expect(decision?.stale).toBe(false);
      expect(decision?.inRoot).toBe(false);
    });

    it("accepts an additional legitimate derived spelling as a re-anchor target", () => {
      const rootMemberTarget = join(workspaceRoot, ".fusion", "worktrees", "holding-fn-909", "api");
      mkdirSync(rootMemberTarget, { recursive: true });
      const decision = decide({ taskId: "FN-909", persistedPath: oldMemberCheckout, additionalDerivedPaths: [rootMemberTarget] });
      expect(decision?.stale).toBe(true);
      expect(decision?.verdict.state).toBe("re-anchor");
      expect(decision?.verdict.anchorPath).toBe(realpathSync(rootMemberTarget));
    });
  });
});

/*
FNXC:WorktreePathRebase 2026-12-16-06:27 (RUFU-538):
The superseded-registration conservatism table. Every shape below is a fact the acquire collision
ladder measures on the SANE-480 production shape (a branch registered under the abandoned root while
the current layout derives a real checkout elsewhere). The predicate is pure: no fs, no store, so the
table states every observable from the closed fact set alone.
*/
describe("classifySupersededWorktreeRegistration", () => {
  const currentRoot = "/home/u/saneca-ws";

  it.each([
    // [name, facts, expected]
    ["saneca child case (nested member segment after the group)", {
      registeredPath: "/home/u/saneca/.fusion/worktrees/sane-546/saneca",
      currentRootDir: currentRoot, groupSegment: "sane-546", registeredExists: false, desiredPathHostsBranch: false,
    }, "dead-managed-registration"],
    ["saneca nested member case (lager-manager)", {
      registeredPath: "/home/u/saneca/.fusion/worktrees/sane-480/lager-manager",
      currentRootDir: currentRoot, groupSegment: "sane-480", registeredExists: false, desiredPathHostsBranch: false,
    }, "dead-managed-registration"],
    ["legacy .worktrees layout with a dead directory", {
      registeredPath: "/home/u/saneca/.worktrees/sane-480",
      currentRootDir: currentRoot, groupSegment: "sane-480", registeredExists: false, desiredPathHostsBranch: false,
    }, "dead-managed-registration"],
    ["existing real tree under another root is never superseded", {
      registeredPath: "/home/u/saneca/.fusion/worktrees/sane-480",
      currentRootDir: currentRoot, groupSegment: "sane-480", registeredExists: true, desiredPathHostsBranch: false,
    }, "not-superseded"],
    ["existing tree under another root while the destination hosts the branch adopts", {
      registeredPath: "/home/u/saneca/.fusion/worktrees/sane-480",
      currentRootDir: currentRoot, groupSegment: "sane-480", registeredExists: true, desiredPathHostsBranch: true,
    }, "same-branch-at-desired-path"],
    ["worktrunk/custom path with no managed marker is untouched", {
      registeredPath: "/home/x/proj-worktrees/branch",
      currentRootDir: currentRoot, groupSegment: "sane-480", registeredExists: false, desiredPathHostsBranch: false,
    }, "not-superseded"],
    ["path inside the current root is never superseded", {
      registeredPath: `${currentRoot}/.fusion/worktrees/sane-480`,
      currentRootDir: currentRoot, groupSegment: "sane-480", registeredExists: false, desiredPathHostsBranch: false,
    }, "not-superseded"],
    ["group segment naming a sibling card is never superseded", {
      registeredPath: "/home/u/saneca/.fusion/worktrees/sane-481",
      currentRootDir: currentRoot, groupSegment: "sane-480", registeredExists: false, desiredPathHostsBranch: false,
    }, "not-superseded"],
    ["case-folded group segment matches", {
      registeredPath: "/home/u/saneca/.fusion/worktrees/SANE-480",
      currentRootDir: currentRoot, groupSegment: "sane-480", registeredExists: false, desiredPathHostsBranch: false,
    }, "dead-managed-registration"],
    ["empty group segment refuses", {
      registeredPath: "/home/u/saneca/.fusion/worktrees/sane-480",
      currentRootDir: currentRoot, groupSegment: "", registeredExists: false, desiredPathHostsBranch: false,
    }, "not-superseded"],
    ["marker without a remainder refuses", {
      registeredPath: "/home/u/saneca/.fusion/worktrees",
      currentRootDir: currentRoot, groupSegment: "sane-480", registeredExists: false, desiredPathHostsBranch: false,
    }, "not-superseded"],
  ] as const)("%s", (_name, facts, expected) => {
    expect(classifySupersededWorktreeRegistration(facts)).toBe(expected);
  });

  it.each([".ai-merge", ".fusion-recovery", ".fusion-worktree-locks"])("refuses the %s container segment", (container) => {
    expect(classifySupersededWorktreeRegistration({
      registeredPath: `/home/u/saneca/.fusion/worktrees/${container}/sane-480`,
      currentRootDir: currentRoot, groupSegment: "sane-480", registeredExists: false, desiredPathHostsBranch: false,
    })).toBe("not-superseded");
  });

  it("keys a hybrid path on the modern marker and refuses when its remainder does not start with the group", () => {
    // The legacy `.worktrees` segment is accepted only when the modern marker is absent. In a hybrid
    // path the modern marker wins, and the segment after it must be the group segment itself.
    expect(classifySupersededWorktreeRegistration({
      registeredPath: "/home/u/saneca/.fusion/worktrees/.worktrees/sane-480",
      currentRootDir: currentRoot, groupSegment: "sane-480", registeredExists: false, desiredPathHostsBranch: false,
    })).toBe("not-superseded");
    expect(classifySupersededWorktreeRegistration({
      registeredPath: "/home/u/saneca/.worktrees/other/.fusion/worktrees/sane-480",
      currentRootDir: currentRoot, groupSegment: "sane-480", registeredExists: false, desiredPathHostsBranch: false,
    })).toBe("dead-managed-registration");
  });

  it("never blesses the in-root adoption shape through this predicate", () => {
    // The registered path IS the desired destination (variant B shape): a strict descendant of the
    // current root, so the shape gate refuses and the acquire lane measures that shape directly.
    expect(classifySupersededWorktreeRegistration({
      registeredPath: `${currentRoot}/lager-manager/.fusion/worktrees/sane-480`,
      currentRootDir: currentRoot, groupSegment: "sane-480", registeredExists: true, desiredPathHostsBranch: true,
    })).toBe("not-superseded");
  });

  it("exposes the predicate from BOTH barrels (index + index.gate stay in sync)", () => {
    // The engine-core vitest project resolves @fusion/core through index.gate.ts, so a gate-barrel
    // omission binds undefined in that lane (the file-scope-lease.test.ts precedent).
    expect(typeof indexBarrel.classifySupersededWorktreeRegistration).toBe("function");
    expect(typeof indexGateBarrel.classifySupersededWorktreeRegistration).toBe("function");
    expect(indexGateBarrel.classifySupersededWorktreeRegistration)
      .toBe(indexBarrel.classifySupersededWorktreeRegistration);
  });
});
