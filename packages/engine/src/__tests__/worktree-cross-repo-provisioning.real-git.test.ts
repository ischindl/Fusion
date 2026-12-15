import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeSessionRegistry } from "../agents/active-session-registry.js";
import { canonicalStepInstanceBranchName } from "../worktree/worktree-names.js";
import { resolveStepWorktreeLayout } from "../execution/step-session-executor.js";
import { acquireTaskWorktree } from "../worktree/worktree-acquisition.js";
import {
  describeTargetRepositoryRefusal,
  resolveProvisioningRepositoryRoot,
  resolveTaskRepositoryRoot,
} from "../worktree/worktree-repository.js";
import { verifyWorktreeInvariants } from "../executor/worktree-verify-invariants.js";

/*
FNXC:CrossRepoProvisioning 2026-09-05-00:00:
STAS-286 / STAS-259. A card may declare `targetRepository` — an absolute path to a
repository that is not the board project's own checkout. These clauses run against
REAL git repositories because the whole defect class is about where git puts the
lane: an assertion about a mocked path would pass while the lane still landed in
the board checkout. Deliberately NO mocking of worktree-pool containment helpers —
the point is to exercise the real containment math.
*/

vi.mock("../worktree/worktree-hooks.js", async () => {
  const actual = await vi.importActual<any>("../worktree/worktree-hooks.js");
  return { ...actual, installTaskWorktreeIdentityGuard: vi.fn().mockResolvedValue(undefined) };
});
vi.mock("../worktree/worktree-db-hydrate.js", () => ({
  hydrateWorktreeDb: vi.fn().mockResolvedValue({ degraded: false, tasksCopied: 0, documentsCopied: 0, artifactsCopied: 0 }),
}));
vi.mock("../worktree/worktree-desktop-artifacts.js", () => ({
  removeDesktopBuildArtifacts: vi.fn().mockResolvedValue({ removed: [], skipped: [], failures: [] }),
}));
vi.mock("../execution/branch-conflicts.js", async () => {
  const actual = await vi.importActual<any>("../execution/branch-conflicts.js");
  return {
    ...actual,
    classifyBootstrapMisbinding: vi.fn().mockResolvedValue({ isBootstrapMisbinding: false, ownCommitCount: 0, foreignCommitCount: 0, nonAttributedCount: 0 }),
    reanchorBranchToBase: vi.fn().mockResolvedValue({ previousTipSha: "abc", newTipSha: "def" }),
  };
});

const cleanup: string[] = [];
function track<T extends string>(path: T): T {
  cleanup.push(path);
  return path;
}

function git(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

function makeRepo(label: string): string {
  const root = track(mkdtempSync(join(tmpdir(), `stas286-${label}-`)));
  git(root, "git init -b main");
  git(root, 'git config user.email "test@example.com"');
  git(root, 'git config user.name "Test User"');
  writeFileSync(join(root, "README.md"), `${label}\n`, "utf-8");
  git(root, "git add README.md");
  git(root, 'git commit -m "init"');
  return root;
}

/** A repository directory that git will refuse to treat as a repository. */
function makePlainDir(label: string): string {
  return track(mkdtempSync(join(tmpdir(), `stas286-${label}-`)));
}

function acquisitionStore() {
  const store: any = {
    getTask: vi.fn().mockResolvedValue(null),
    listTasks: vi.fn().mockResolvedValue([]),
    updateTask: vi.fn().mockResolvedValue(undefined),
    updateTaskAtomic: vi.fn().mockImplementation(async (_id: string, updater: any) => updater(null)),
    logEntry: vi.fn().mockResolvedValue(undefined),
    getSettings: vi.fn().mockResolvedValue({}),
    getWorktreeBackendsForProject: vi.fn().mockResolvedValue([]),
  };
  return store;
}

function persistedWorktreeWrites(store: any): string[] {
  return store.updateTask.mock.calls
    .map((call: any[]) => (call[1] && typeof call[1].worktree === "string" ? call[1].worktree : null))
    .filter((value: unknown): value is string => typeof value === "string");
}

afterEach(() => {
  vi.clearAllMocks();
  activeSessionRegistry.clear();
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("resolveTaskRepositoryRoot — the one rule for which repository a card is in", () => {
  it("returns the project root verbatim when nothing is declared, without touching the filesystem", () => {
    // A path that cannot exist proves the helper is pure path arithmetic: a
    // probing or normalizing helper would resolve, stat, or fall back here.
    const projectRoot = join(tmpdir(), "stas286-does-not-exist", "board-checkout");
    expect(resolveTaskRepositoryRoot({ targetRepository: null }, projectRoot)).toBe(projectRoot);
    expect(resolveTaskRepositoryRoot({ targetRepository: "  " }, projectRoot)).toBe(projectRoot);
    expect(resolveTaskRepositoryRoot({}, projectRoot)).toBe(projectRoot);
  });

  it("routes a declared target to that repository", () => {
    const projectRoot = "/board/check";
    const target = "/somewhere/else/service";
    expect(resolveTaskRepositoryRoot({ targetRepository: target }, projectRoot)).toBe(target);
  });

  it("treats a declaration equal to the project root as a no-op", () => {
    const projectRoot = "/board/check";
    expect(resolveTaskRepositoryRoot({ targetRepository: projectRoot }, projectRoot)).toBe(projectRoot);
    expect(resolveTaskRepositoryRoot({ targetRepository: `${projectRoot}/` }, projectRoot)).toBe(projectRoot);
  });
});

describe("resolveProvisioningRepositoryRoot — where acquisition is allowed to provision", () => {
  it("provisions in the declared repository", () => {
    const target = "/targets/service";
    expect(resolveProvisioningRepositoryRoot({ id: "ST-1", targetRepository: target }, "/board/check")).toBe(target);
  });

  it("refuses a relative or home-relative declaration instead of joining it onto the project root", () => {
    // The silent join is STAS-259 re-disguised: a lane in the board checkout
    // while a different path sits on the card.
    expect(() => resolveProvisioningRepositoryRoot({ id: "ST-1", targetRepository: "service" }, "/board/check"))
      .toThrow(/absolute path/);
    expect(() => resolveProvisioningRepositoryRoot({ id: "ST-1", targetRepository: "~/service" }, "/board/check"))
      .toThrow(/absolute path/);
  });

  it("ignores a declaration on a workspace card with a warning, because workspace routing owns per-repo lanes", () => {
    const warns: string[] = [];
    const root = resolveProvisioningRepositoryRoot(
      { id: "ST-1", targetRepository: "/targets/service" },
      "/board/check",
      { workspaceContext: { workspaceRootDir: "/ws", repoRelPath: "packages/a" }, logger: { warn: (m) => warns.push(m) } },
    );
    expect(root).toBe("/board/check");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("ignored for a workspace task");
  });
});

describe("describeTargetRepositoryRefusal — what cannot host a cross-repo lane", () => {
  it("accepts a real git repository", async () => {
    const target = makeRepo("target");
    expect(await describeTargetRepositoryRefusal(target, { worktreesDir: undefined })).toBeNull();
  });

  it("names a missing directory and a non-repository directory", async () => {
    const missing = join(makePlainDir("missing-parent"), "gone");
    await expect(describeTargetRepositoryRefusal(missing, { worktreesDir: undefined })).resolves.toContain("does not exist");

    const plain = makePlainDir("plain");
    await expect(describeTargetRepositoryRefusal(plain, { worktreesDir: undefined })).resolves.toContain("not a git repository");
  });

  it("refuses the mixed-ownership shape: a configured absolute worktreesDir cannot own a cross-repo lane", async () => {
    const target = makeRepo("mixed");
    const absoluteWorktreesDir = join(makePlainDir("outer-lanes"), "lanes");
    const refusal = await describeTargetRepositoryRefusal(target, { worktreesDir: absoluteWorktreesDir });
    expect(refusal).toContain("expands to an absolute path");
    // A project-relative layout follows the target repository and stays coherent.
    expect(await describeTargetRepositoryRefusal(target, { worktreesDir: ".fusion/worktrees" })).toBeNull();
  });
});

describe("acquireTaskWorktree honors the declared target repository", () => {
  let projectRoot: string;
  let targetRoot: string;
  beforeEach(() => {
    projectRoot = makeRepo("board");
    targetRoot = makeRepo("target");
  });

  function task(overrides: Record<string, unknown> = {}) {
    return {
      id: "ST-1",
      title: "Cross-repo card",
      description: "",
      worktree: null,
      branch: null,
      ...overrides,
    } as any;
  }

  it("lands an undeclared card in the project checkout (unchanged behavior)", async () => {
    const store = acquisitionStore();
    const result = await acquireTaskWorktree({
      task: task(), rootDir: projectRoot, store, settings: { worktreesDir: ".worktrees" }, runInitCommand: false,
    });
    expect(result.worktreePath.startsWith(join(projectRoot, ".worktrees"))).toBe(true);
    expect(persistedWorktreeWrites(store)).toContain(result.worktreePath);
  });

  it("provisions a declared cross-repo card inside the DECLARED repository, not the board checkout", async () => {
    const store = acquisitionStore();
    const result = await acquireTaskWorktree({
      task: task({ targetRepository: targetRoot }), rootDir: projectRoot, store,
      settings: { worktreesDir: ".worktrees" }, runInitCommand: false,
    });

    expect(result.worktreePath.startsWith(join(targetRoot, ".worktrees"))).toBe(true);
    expect(result.worktreePath.startsWith(projectRoot)).toBe(false);
    expect(persistedWorktreeWrites(store)).toContain(result.worktreePath);

    // Git itself must agree which repository owns the lane.
    expect(git(targetRoot, "git worktree list --porcelain")).toContain(result.worktreePath);
    expect(git(projectRoot, "git worktree list --porcelain")).not.toContain(result.worktreePath);
    expect(existsSync(join(projectRoot, ".worktrees"))).toBe(false);

    /*
     * FNXC:CrossRepoProvisioning 2026-12-13-07:50 (RUFU-847): the exact STAS-259 measurement — inside the
     * acquired lane, `git rev-parse --git-common-dir` must resolve to the DECLARED repository's common git
     * directory. Pre-fix this resolved to the project checkout while the scope files were absent, which is
     * the red state this suite was committed red-first against.
     */
    /*
     * FNXC:CrossRepoProvisioning 2026-12-13-08:20 (RUFU-847): `--git-common-dir` answers a path
     * RELATIVE TO THE CWD it ran in (`.git` at a repository root, an absolute path inside a linked
     * worktree), so comparing the raw answers compared two coordinate systems, not two repositories.
     * `--path-format=absolute` puts both answers in one frame; the invariant is unchanged: the lane's
     * common git directory IS the declared repository's.
     */
    const commonDir = git(result.worktreePath, "git rev-parse --path-format=absolute --git-common-dir");
    const declaredCommonDir = git(targetRoot, "git rev-parse --path-format=absolute --git-common-dir");
    expect(commonDir).toBe(declaredCommonDir);
  });

  /*
   * FNXC:CrossRepoProvisioning 2026-12-13-07:50 (RUFU-847): a refusal is terminal for the dispatch and
   * repeats identically — a second attempt never silently degrades into project-repository acquisition.
   */
  it("refuses the SAME unusable declaration on a second attempt instead of degrading to the project repository", async () => {
    const store = acquisitionStore();
    const missing = join(targetRoot, "no-such-repository");
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(acquireTaskWorktree({
        task: task({ targetRepository: missing }), rootDir: projectRoot, store,
        settings: { worktreesDir: ".worktrees" }, runInitCommand: false,
      })).rejects.toThrow(/cannot host its lane/);
    }
    expect(persistedWorktreeWrites(store)).toEqual([]);
    expect(existsSync(join(projectRoot, ".worktrees"))).toBe(false);
    expect(existsSync(join(targetRoot, ".worktrees"))).toBe(false);
  });

  it("fails loud, records the reason on the card, and creates no lane when the declared target is missing", async () => {
    const store = acquisitionStore();
    const missing = join(targetRoot, "no-such-repository");
    await expect(acquireTaskWorktree({
      task: task({ targetRepository: missing }), rootDir: projectRoot, store,
      settings: { worktreesDir: ".worktrees" }, runInitCommand: false,
    })).rejects.toThrow(/cannot host its lane/);

    const logged = store.logEntry.mock.calls.map((call: any[]) => String(call[1])).join("\n");
    expect(logged).toContain(missing);
    expect(logged).toContain("does not exist");
    expect(persistedWorktreeWrites(store)).toEqual([]);
    expect(existsSync(join(projectRoot, ".worktrees"))).toBe(false);
    expect(existsSync(join(targetRoot, ".worktrees"))).toBe(false);
  });

  it("fails loud rather than falling back to the board checkout when the target is not a git repository", async () => {
    const store = acquisitionStore();
    const plain = makePlainDir("not-a-repo");
    await expect(acquireTaskWorktree({
      task: task({ targetRepository: plain }), rootDir: projectRoot, store,
      settings: { worktreesDir: ".worktrees" }, runInitCommand: false,
    })).rejects.toThrow(/not a git repository/);

    expect(store.logEntry.mock.calls.map((call: any[]) => String(call[1])).join("\n")).toContain("not a git repository");
    expect(persistedWorktreeWrites(store)).toEqual([]);
    expect(existsSync(join(projectRoot, ".worktrees"))).toBe(false);
  });

  it("refuses the mixed-ownership layout instead of producing a lane owned by two repositories", async () => {
    const store = acquisitionStore();
    const outerLanes = join(makePlainDir("outer"), "lanes");
    await expect(acquireTaskWorktree({
      task: task({ targetRepository: targetRoot }), rootDir: projectRoot, store,
      settings: { worktreesDir: outerLanes }, runInitCommand: false,
    })).rejects.toThrow(/expands to an absolute path/);

    expect(store.logEntry.mock.calls.map((call: any[]) => String(call[1])).join("\n")).toContain("expands to an absolute path");
    expect(persistedWorktreeWrites(store)).toEqual([]);
  });
});

describe("verifyWorktreeInvariants measures a cross-repo lane in its own repository", () => {
  function invariantStore() {
    return {
      getTask: vi.fn().mockResolvedValue(null),
      updateTask: vi.fn().mockResolvedValue(undefined),
      logEntry: vi.fn().mockResolvedValue(undefined),
      getSettings: vi.fn().mockResolvedValue({ worktreesDir: ".worktrees" }),
    };
  }

  function invariantDeps(rootDir: string, store: any) {
    return {
      rootDir,
      store,
      workspaceConfig: null,
      getActiveWorktreePaths: () => [],
      getRunContextFor: () => undefined,
      emitWorktreeReanchoredAudit: vi.fn().mockResolvedValue(undefined),
    } as any;
  }

  /** Provision a real lane in `repoRoot` carrying one task-attributed commit. */
  function seedLane(repoRoot: string, laneName: string, branch: string, taskId: string): string {
    const lanePath = join(repoRoot, ".worktrees", laneName);
    mkdirSync(join(repoRoot, ".worktrees"), { recursive: true });
    git(repoRoot, `git worktree add -b ${branch} '${lanePath}'`);
    writeFileSync(join(lanePath, "work.txt"), "delivered\n", "utf-8");
    git(lanePath, "git add work.txt");
    git(lanePath, `git commit -m "work" -m "Fusion-Task-Id: ${taskId}"`);
    return lanePath;
  }

  it("accepts a correctly anchored cross-repo lane (it is not wrong_toplevel)", async () => {
    const projectRoot = makeRepo("board-2");
    const targetRoot = makeRepo("target-2");
    const lanePath = seedLane(targetRoot, "st-2", "fusion/st-2", "ST-2");
    const store = invariantStore();

    const result = await verifyWorktreeInvariants(
      invariantDeps(projectRoot, store),
      { id: "ST-2", branch: "fusion/st-2", worktree: lanePath, targetRepository: targetRoot } as any,
    );

    expect(result).toEqual({ ok: true });
  });

  it("still rejects a lane that belongs to neither repository", async () => {
    const projectRoot = makeRepo("board-3");
    const targetRoot = makeRepo("target-3");
    const stranger = makeRepo("stranger");
    const lanePath = seedLane(stranger, "st-3", "fusion/st-3", "ST-3");
    const store = invariantStore();

    const result = await verifyWorktreeInvariants(
      invariantDeps(projectRoot, store),
      { id: "ST-3", branch: "fusion/st-3", worktree: lanePath, targetRepository: targetRoot } as any,
    );

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ reason: "wrong_toplevel" });
  });

  it("still fails a DECLARED card whose persisted lane sits in the board project checkout", async () => {
    // A moved reference must not switch the check off: the declaration says the
    // work belongs in the target repository, so a lane that points back at the
    // project checkout is a stale/wrong anchor, not a reason to relax the gate.
    const projectRoot = makeRepo("board-5");
    const targetRoot = makeRepo("target-5");
    const staleLane = seedLane(projectRoot, "st-5", "fusion/st-5", "ST-5");
    const store = invariantStore();

    const result = await verifyWorktreeInvariants(
      invariantDeps(projectRoot, store),
      { id: "ST-5", branch: "fusion/st-5", worktree: staleLane, targetRepository: targetRoot } as any,
    );

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ reason: "wrong_toplevel" });
  });

  it("leaves an undeclared card's invariant measurement on the project root", async () => {
    const projectRoot = makeRepo("board-4");
    const lanePath = seedLane(projectRoot, "st-4", "fusion/st-4", "ST-4");
    const store = invariantStore();

    const result = await verifyWorktreeInvariants(
      invariantDeps(projectRoot, store),
      { id: "ST-4", branch: "fusion/st-4", worktree: lanePath } as any,
    );

    expect(result).toEqual({ ok: true });
  });
});

/*
FNXC:CrossRepoProvisioning 2026-09-05-01:45: STAS-286. A parallel step lane is a task
lane too, and it is built by a raw `git worktree add` run from the task's own lane, so its
branch always lands in the repository that lane belongs to. Placing its DIRECTORY under
the board project instead would leave a lane that one repository administers and another
owns: invisible to its own repository's registration list, outside every containment
check, and unremovable by the cleanup that deletes it. These clauses run the executor's
own command against real git so the mixed-root arrangement cannot be papered over.
*/
describe("a parallel step lane follows the card's declared repository", () => {
  function seedLaneIn(repoRoot: string, laneName: string, branch: string, taskId: string): string {
    const lanePath = join(repoRoot, ".worktrees", laneName);
    mkdirSync(join(repoRoot, ".worktrees"), { recursive: true });
    git(repoRoot, `git worktree add -b ${branch} '${lanePath}'`);
    writeFileSync(join(lanePath, "work.txt"), "delivered\n", "utf-8");
    git(lanePath, "git add work.txt");
    git(lanePath, `git commit -m "work" -m "Fusion-Task-Id: ${taskId}"`);
    return lanePath;
  }

  function registeredWorktreeLines(repoRoot: string): string[] {
    return git(repoRoot, "git worktree list --porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "));
  }

  it("creates the declared card's step lane in the declared repository, unknown to the board checkout", () => {
    const boardRoot = makeRepo("board-step-1");
    const targetRoot = makeRepo("target-step-1");
    const taskLane = seedLaneIn(targetRoot, "st-7", "fusion/st-7", "ST-7");

    const layout = resolveStepWorktreeLayout({ id: "ST-7", targetRepository: targetRoot }, boardRoot, undefined, 0);

    expect(layout.repositoryRoot).toBe(targetRoot);
    expect(layout.worktreePath.startsWith(join(targetRoot, ".fusion", "worktrees"))).toBe(true);
    expect(layout.worktreePath.startsWith(boardRoot)).toBe(false);

    // The executor's own command, run from the task's lane exactly as it does.
    git(taskLane, `git worktree add -b ${layout.branchName} '${layout.worktreePath}' HEAD`);

    expect(existsSync(join(layout.worktreePath, "work.txt"))).toBe(true);
    expect(registeredWorktreeLines(targetRoot).some((line) => line.includes("st-7-step-0"))).toBe(true);

    // The board checkout must know nothing about a lane it does not own.
    expect(existsSync(join(boardRoot, ".fusion", "worktrees", "st-7-step-0"))).toBe(false);
    expect(registeredWorktreeLines(boardRoot).some((line) => line.includes("st-7-step-0"))).toBe(false);
  });

  it("keeps an undeclared card's step lane on the project root, with today's path and branch", () => {
    const boardRoot = makeRepo("board-step-2");

    const layout = resolveStepWorktreeLayout({ id: "ST-8" }, boardRoot, undefined, 3);

    expect(layout.repositoryRoot).toBe(boardRoot);
    expect(layout.worktreePath).toBe(join(boardRoot, ".fusion", "worktrees", "st-8-step-3"));
    expect(layout.branchName).toBe(canonicalStepInstanceBranchName("ST-8", 3));
  });
});
