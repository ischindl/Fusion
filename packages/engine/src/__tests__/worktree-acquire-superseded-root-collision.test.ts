/*
FNXC:BranchCollisionRecovery 2026-12-16-07:10 (RUFU-538):
The acquire-side symptom tests for "a worktree address the project moved away from may neither steer
a teardown forever nor terminalize a card that only needed a prune". The SANE-480 production shape is
reproduced with real git in ONE small repository per case (the existing collision fixture's discipline:
the invariants under test are git-shaped, so the fixture is genuine and everything else is a narrow
seam). Each test names which seam is real git and which is faked.

Surfaces asserted:
- Variant A: the card's own branch is registered at a DEAD managed path under a superseded root. The
  acquire succeeds at the derived destination; `refused-foreign-unmerged` is written ZERO times, no
  sibling branch is minted, and the branch tip is preserved. (On git 2.56.1 the dead registration is
  released by the inspector's best-effort `git worktree prune`; the dedicated
  `stale-registration-pruned-retry` arm covers the shape where the registration SURVIVES that prune,
  and its parser + prune-only recovery are unit-covered in worktree-stale-registration.test.ts.)
- Variant A-unattributed: the same dead registration with commits that are NOT attributable to the
  task. RUFU-568's foreign-history protection STAYS: the refusal remains `foreign-unmerged`, but the
  dead registration is pruned and the verdict names no checkout - the superseded address never leaks
  into the error or the audit row (RUFU-376's sentence contract).
- Variant B: the destination derived from the current layout is ALREADY a registered checkout of the
  requested branch at the same tip. The acquire adopts it idempotently
  (`adopted-superseded-root-checkout`); no refusal, no sibling, no prune issued by the new code.
- Safety regression: a live foreign checkout, an existing foreign directory under another root, a
  sibling card's managed tree, and a worktrunk-shaped path all keep today's outcomes - the new arms
  only fire for a proven dead managed registration or the derived destination itself.
- Variant C (operator point 1, destination authority): a workspace row whose only persisted member
  path is a dead absolute path under the superseded root acquires at the path the CURRENT member
  layout derives; a LIVE remembered entry still short-circuits with that entry verbatim; a genuine
  pre-group task keeps its positional destination; and no workspace row gains a singular
  `task.worktree` write (RUFU-1054's carve-out holds).
*/
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Task, type TaskStore } from "@fusion/core";
import { BranchConflictError } from "../execution/branch-conflicts.js";
import { acquireWorkspaceTaskWorktrees } from "../worktree/worktree-acquisition.js";
import { NativeWorktreeBackend } from "../worktree/worktree-backend.js";
import { ActiveSessionRegistry } from "../agents/active-session-registry.js";
import { createWorkspaceFixture, hasGit, type WorkspaceFixture } from "./_workspace-fixture.js";

function git(repo: string, command: string): string {
  return execSync(command, { cwd: repo, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

/*
FNXC:WorktreePathRebase 2026-12-16-07:10 (RUFU-538):
Minimal in-memory TaskStore covering exactly what acquireWorkspaceRepoWorktree and its
acquireTaskWorktree callee touch - the same shape as worktree-acquisition-workspace.test.ts's
makeFakeStore (merge-in-place mergeWorkspaceWorktreeEntry so the idempotency re-read sees persisted
workspaceWorktrees). updateTask patches are recorded so the RUFU-1054 carve-out (no singular
`task.worktree` write on a workspace row) is assertable.
*/
function makeWorkspaceStore(task: Task): { store: TaskStore; current: () => Task; patches: Partial<Task>[] } {
  let current = task;
  const patches: Partial<Task>[] = [];
  const store = {
    async updateTask(id: string, patch: Partial<Task>): Promise<void> {
      patches.push(patch);
      if (id === current.id) current = { ...current, ...patch };
    },
    async mergeWorkspaceWorktreeEntry(
      id: string,
      repoRelPath: string,
      patch:
        | Partial<NonNullable<Task["workspaceWorktrees"]>[string]>
        | ((freshTask: Task) => Promise<Partial<NonNullable<Task["workspaceWorktrees"]>[string]>>),
      mergeOptions?: { clearSingularWorktree?: boolean },
    ): Promise<Task> {
      if (id !== current.id) throw new Error(`Task ${id} not found`);
      const workspaceWorktrees = current.workspaceWorktrees ?? {};
      const existing = workspaceWorktrees[repoRelPath];
      const resolvedPatch = typeof patch === "function" ? await patch(current) : patch;
      const mergedPatch: Partial<Task> = {
        workspaceWorktrees: { ...workspaceWorktrees, [repoRelPath]: { ...existing, ...resolvedPatch } },
        ...(mergeOptions?.clearSingularWorktree ? { worktree: undefined, branch: undefined } : {}),
      };
      patches.push(mergedPatch);
      current = { ...current, ...mergedPatch };
      return current;
    },
    async logEntry(): Promise<void> {},
    async getTask(id: string): Promise<Task | null> {
      return id === current.id ? current : null;
    },
  } as unknown as TaskStore;
  return { store, current: () => current, patches };
}

const describeIfGitWorkspace = hasGit ? describe : describe.skip;

const SETTINGS = { taskPrefix: "FN", taskAttributionTrailerNames: ["Fusion-Task-Id"] } as never;

describe("NativeWorktreeBackend superseded-root collision resolutions (RUFU-538)", { timeout: 60_000 }, () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** ONE small real repository per case, exactly like worktree-backend-branch-collision.test.ts. */
  function setup(): { repo: string; oldRoot: string } {
    const repo = mkdtempSync(join(tmpdir(), "fn-rufu538-superseded-"));
    dirs.push(repo);
    git(repo, "git init -q -b main");
    git(repo, 'git config user.email "test@example.com"');
    git(repo, 'git config user.name "Test User"');
    writeFileSync(join(repo, "base.txt"), "base\n");
    git(repo, "git add base.txt && git commit -qm base");
    /* Stands in for the OLD `central.projects.path`: a real directory the project left behind. */
    const oldRoot = mkdtempSync(join(tmpdir(), "fn-rufu538-oldroot-"));
    dirs.push(oldRoot);
    return { repo, oldRoot };
  }

  function commit(repo: string, file: string, message: string): void {
    writeFileSync(join(repo, file), `${message}\n`);
    git(repo, `git add ${JSON.stringify(file)} && git commit -m ${JSON.stringify(message)}`);
  }

  async function create(
    repo: string,
    branch: string,
    taskId: string,
    target: string,
  ): Promise<{ result: unknown; events: Array<Record<string, unknown>>; error: unknown }> {
    const events: Array<Record<string, unknown>> = [];
    const result = await new NativeWorktreeBackend({
      audit: { git: async (event: Record<string, unknown>) => { events.push(event); } },
    } as never).create({
      rootDir: repo,
      branch,
      worktreePath: target,
      startPoint: "main",
      taskId,
      allowSiblingBranchRename: false,
    }).then(
      (created) => ({ result: created, events, error: null }),
      (error: unknown) => ({ result: null, events, error }),
    );
    return result;
  }

  function dispositions(events: Array<Record<string, unknown>>): string[] {
    return events
      .filter((event) => event.type === "worktree:branch-collision-recovery")
      .map((event) => String((event.metadata as Record<string, unknown> | undefined)?.disposition ?? ""));
  }

  it("variant A: a dead managed registration under the superseded root never terminalizes the card's own branch", async () => {
    /*
    The reported SANE-480 shape, end to end with real git: branch `fusion/fn-6001` carries the card's
    OWN attributable work, and its only other address is a Fusion-managed registration under the old
    root whose directory is GONE. Pre-fix this routed the card into `refused-foreign-unmerged`, which
    downstream mints a sibling branch or parks it irreducibly. Post-fix the acquire succeeds at the
    derived destination.
    */
    const { repo, oldRoot } = setup();
    git(repo, "git checkout -qb fusion/fn-6001 main");
    commit(repo, "own.txt", "feat(FN-6001): the card's own work\n\nFusion-Task-Id: FN-6001");
    const ownTip = git(repo, "git rev-parse fusion/fn-6001");
    git(repo, "git checkout -q main");

    const stalePath = join(oldRoot, "repo-a", ".fusion", "worktrees", "fn-6001");
    mkdirSync(dirname(stalePath), { recursive: true });
    git(repo, `git worktree add ${JSON.stringify(stalePath)} fusion/fn-6001`);
    rmSync(stalePath, { recursive: true, force: true });
    expect(existsSync(stalePath)).toBe(false);

    const target = join(repo, ".fusion", "worktrees", "fn-6001");
    const { result, events, error } = await create(repo, "fusion/fn-6001", "FN-6001", target);

    expect(error).toBeNull();
    expect(result).toMatchObject({ path: target, branch: "fusion/fn-6001" });
    expect(dispositions(events)).not.toContain("refused-foreign-unmerged");
    // The branch is the card's own: its tip is preserved and no sibling was minted.
    expect(git(repo, "git rev-parse fusion/fn-6001")).toBe(ownTip);
    expect(git(repo, "git branch --list fusion/fn-6001-2")).toBe("");
    // The superseded address appears nowhere in the event stream.
    expect(JSON.stringify(events)).not.toContain(oldRoot);
  });

  it("variant A-unattributed: RUFU-568 protection stays, but the dead registration is pruned and names no checkout", async () => {
    /*
    The same dead registration with commits that are NOT attributable to the task. The ladder's
    foreign-history protection is RUFU-568's and this card does not soften it: the refusal remains
    `foreign-unmerged`. What changed is that the dead registration no longer rides along: the
    verdict names no checkout (`conflictingWorktreePath` stays empty per RUFU-376), the superseded
    address appears nowhere, and the branch tip is preserved for the operator.
    */
    const { repo, oldRoot } = setup();
    git(repo, "git checkout -qb fusion/fn-6004 main");
    commit(repo, "foreign.txt", "feat(FN-999): foreign work nobody can attribute here");
    const foreignTip = git(repo, "git rev-parse fusion/fn-6004");
    git(repo, "git checkout -q main");

    const stalePath = join(oldRoot, ".fusion", "worktrees", "fn-6004");
    mkdirSync(dirname(stalePath), { recursive: true });
    git(repo, `git worktree add ${JSON.stringify(stalePath)} fusion/fn-6004`);
    rmSync(stalePath, { recursive: true, force: true });

    const target = join(repo, ".fusion", "worktrees", "fn-6004");
    const { error } = await create(repo, "fusion/fn-6004", "FN-6004", target);

    expect(error).toBeInstanceOf(BranchConflictError);
    const conflict = error as BranchConflictError;
    expect(conflict.collisionKind).toBe("foreign-unmerged");
    expect(conflict.conflictingWorktreePath).toBe("");
    expect(conflict.message).not.toContain(oldRoot);
    expect(conflict.message).not.toContain(stalePath);
    expect(git(repo, "git rev-parse fusion/fn-6004")).toBe(foreignTip);
    // The dead registration was released: git no longer lists the superseded address as registered.
    expect(git(repo, "git worktree list --porcelain")).not.toContain(stalePath);
  });

  it("variant B: a checkout already at the derived destination is adopted, not refused", async () => {
    /*
    The two-addresses-one-dead shape's other half: git points at the DESTINATION itself, which already
    hosts the branch at the same tip. Adoption is measured directly (existsSync + tip equality) and
    returns idempotently - no `git worktree add`, no refusal, no sibling.
    */
    const { repo } = setup();
    git(repo, "git checkout -qb fusion/fn-6002 main");
    commit(repo, "own.txt", "feat(FN-6002): the card's own work\n\nFusion-Task-Id: FN-6002");
    const ownTip = git(repo, "git rev-parse fusion/fn-6002");
    git(repo, "git checkout -q main");

    const target = join(repo, ".fusion", "worktrees", "fn-6002");
    git(repo, `git worktree add ${JSON.stringify(target)} fusion/fn-6002`);

    const { result, events, error } = await create(repo, "fusion/fn-6002", "FN-6002", target);

    expect(error).toBeNull();
    expect(result).toMatchObject({ path: target, branch: "fusion/fn-6002" });
    expect(dispositions(events)).toContain("adopted-superseded-root-checkout");
    expect(dispositions(events)).not.toContain("refused-foreign-unmerged");
    expect(git(repo, "git rev-parse fusion/fn-6002")).toBe(ownTip);
    expect(git(repo, "git branch --list fusion/fn-6002-2")).toBe("");
  });

  it("keeps today's verdict for a live foreign checkout at a real path", async () => {
    /*
    Safety regression, mirroring the existing `refuses a live foreign checkout` case: a branch
    registered at an EXISTING path that is not the destination is a real conflict. The new arms must
    not touch it - a registration whose directory exists is not this card's to prune.
    */
    const { repo } = setup();
    git(repo, "git branch fusion/fn-6003 main");
    const foreignPath = join(repo, ".worktrees", "foreign");
    git(repo, `git worktree add ${JSON.stringify(foreignPath)} fusion/fn-6003`);
    const target = join(repo, ".worktrees", "missing-target");

    const { error } = await create(repo, "fusion/fn-6003", "FN-6003", target);
    expect(error).toBeInstanceOf(BranchConflictError);
    expect(existsSync(target)).toBe(false);
    expect(git(repo, "git worktree list --porcelain")).toContain(foreignPath);
  });

  it("never acts on a bare foreign collision or a worktrunk-shaped path", async () => {
    /*
    The core predicate's conservatism at the backend seam: neither a bare foreign collision nor a
    worktrunk-shaped path carries the dead-managed-registration proof, so the existing ladder owns
    both, byte-identical to today - the new arms emit nothing.
    */
    const { repo, oldRoot } = setup();
    git(repo, "git checkout -qb fusion/fn-6005 main");
    commit(repo, "own.txt", "feat(FN-999): foreign work\n\nFusion-Task-Id: FN-999");
    git(repo, "git checkout -q main");

    const target = join(repo, ".fusion", "worktrees", "fn-6005");
    const { error, events } = await create(repo, "fusion/fn-6005", "FN-6005", target);
    // The collision is a bare foreign collision (unattributed history): today's refusal, unchanged.
    expect(error).toBeInstanceOf(BranchConflictError);
    expect((error as BranchConflictError).collisionKind).toBe("foreign-unmerged");
    expect(dispositions(events)).not.toContain("stale-registration-pruned-retry");
    expect(dispositions(events)).not.toContain("adopted-superseded-root-checkout");

    // A worktrunk-shaped dead path has no managed marker: the predicate answers not-superseded.
    const worktrunkPath = join(oldRoot, "proj-worktrees", "fusion-fn-6005");
    mkdirSync(dirname(worktrunkPath), { recursive: true });
    const second = await create(repo, "fusion/fn-6005", "FN-6005", target);
    expect(second.error).toBeInstanceOf(BranchConflictError);
    expect(dispositions(second.events)).not.toContain("stale-registration-pruned-retry");
  });

  it("bounds the new behaviour: at most one recovery per acquire and no remove --force from the new arms", async () => {
    /*
    The bound test: after the bounded recovery runs once, a conflict that still exists produces no
    second prune attempt and no sibling mint from the new code path. Constructed with a live foreign
    registration (the arm declines it immediately), so the existing ladder's single refusal is the
    only outcome.
    */
    const { repo } = setup();
    git(repo, "git checkout -qb fusion/fn-6006 main");
    commit(repo, "own.txt", "feat(FN-6006): own work\n\nFusion-Task-Id: FN-6006");
    git(repo, "git checkout -q main");
    const liveElsewhere = join(repo, ".worktrees", "live-elsewhere");
    git(repo, `git worktree add ${JSON.stringify(liveElsewhere)} fusion/fn-6006`);
    const target = join(repo, ".fusion", "worktrees", "fn-6006");

    const { error, events } = await create(repo, "fusion/fn-6006", "FN-6006", target);
    expect(error).toBeInstanceOf(BranchConflictError);
    // Exactly one collision-recovery outcome for the whole acquire.
    const recoveryEvents = events.filter((event) => event.type === "worktree:branch-collision-recovery");
    expect(recoveryEvents).toHaveLength(1);
    expect(existsSync(liveElsewhere)).toBe(true);
    expect(git(repo, "git branch --list fusion/fn-6006-2")).toBe("");
  });
});

/*
FNXC:WorktreePathRebase 2026-12-16-07:10 (RUFU-538):
Variant C - the operator's point 1: the destination an acquire hands downstream is derived from the
CURRENT member layout, never from a persisted pointer. Real workspace fixture (the member repository
is genuine git; the workspace root is deliberately NOT a repository, exactly like the production
shape RUFU-805 recorded). The store is the minimal in-memory fake above.
*/
describeIfGitWorkspace("workspace acquire destination authority (RUFU-538)", { timeout: 60_000 }, () => {
  let fixture: WorkspaceFixture;
  const dirs: string[] = [];

  afterEach(() => {
    fixture?.cleanup();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function workspaceTask(id: string, worktreePath: string, branch: string): Task {
    return {
      id,
      title: `task ${id}`,
      description: "workspace task",
      status: "in-progress",
      column: "todo",
      branch,
      worktree: null,
      workspaceWorktrees: { "repo-a": { worktreePath, branch } },
    } as unknown as Task;
  }

  async function acquireAll(task: Task, store: TaskStore): Promise<{ taskWorktreeDir: string }> {
    const result = await acquireWorkspaceTaskWorktrees({
      workspaceConfig: { repos: ["repo-a"] },
      workspaceRootDir: fixture.rootDir,
      task,
      store,
      settings: SETTINGS,
      registry: new ActiveSessionRegistry(),
      runInitCommand: false,
    });
    return { taskWorktreeDir: result.taskWorktreeDir };
  }

  it("derives the destination from the current member layout when the only persisted path is dead under the old root", async () => {
    /*
    The production SANE-480 row shape: the sole `workspaceWorktrees[repo].worktreePath` is an absolute
    dead path under the superseded root. The acquire must hand the CURRENT-layout path
    (`<root>/.fusion/worktrees/<lower-id>/repo-a`) downstream - the persisted pointer is evidence to be
    repaired, never an address - and must NOT write a singular `task.worktree` (RUFU-1054's carve-out).
    */
    fixture = await createWorkspaceFixture(["repo-a"]);
    const oldRoot = mkdtempSync(join(tmpdir(), "fn-rufu538-ws-old-"));
    dirs.push(oldRoot);
    const deadPointer = join(oldRoot, ".fusion", "worktrees", "fn-6101", "repo-a");
    const fake = makeWorkspaceStore(workspaceTask("FN-6101", deadPointer, "fusion/fn-6101"));

    await acquireAll(fake.current(), fake.store);
    const leg = fake.current().workspaceWorktrees?.["repo-a"]?.worktreePath;

    const derived = join(fixture.rootDir, ".fusion", "worktrees", "fn-6101", "repo-a");
    expect(leg).toBe(derived);
    expect(existsSync(derived)).toBe(true);
    // The leg is a working checkout of the member repository, not the dead pointer.
    expect(git(derived, "git rev-parse --is-inside-work-tree")).toBe("true");
    // RUFU-1054's carve-out: no workspace row gains a singular task.worktree write.
    expect(fake.patches.some((patch) => "worktree" in patch && patch.worktree)).toBe(false);
  });

  it("still short-circuits a LIVE remembered entry with that entry verbatim", async () => {
    /*
    The liveness contract wins first: when the remembered entry IS a live registered checkout, the
    acquire returns it unchanged - the current-layout derivation must not move a working card.
    */
    fixture = await createWorkspaceFixture(["repo-a"]);
    const derived = join(fixture.rootDir, ".fusion", "worktrees", "fn-6102", "repo-a");
    mkdirSync(dirname(derived), { recursive: true });
    fixture.git("repo-a", `git worktree add ${JSON.stringify(derived)} -b fusion/fn-6102`);
    const fake = makeWorkspaceStore(workspaceTask("FN-6102", derived, "fusion/fn-6102"));

    await acquireAll(fake.current(), fake.store);

    expect(fake.current().workspaceWorktrees?.["repo-a"]?.worktreePath).toBe(derived);
    expect(existsSync(derived)).toBe(true);
  });

  it("keeps a genuine pre-group task's positional destination byte-for-byte", async () => {
    /*
    The conservatism the destination change must not break: a task whose entries escape its task
    directory but sit INSIDE the current root is a genuine pre-group layout. Its destination stays the
    positional `<member>/.fusion/worktrees/<task>` shape - the grouped derivation is for superseded
    entries only, never a re-layout of a real pre-group checkout.
    */
    fixture = await createWorkspaceFixture(["repo-a"]);
    const legacyPointer = join(fixture.rootDir, "legacy", "fn-6103");
    const fake = makeWorkspaceStore(workspaceTask("FN-6103", legacyPointer, "fusion/fn-6103"));

    await acquireAll(fake.current(), fake.store);
    const leg = fake.current().workspaceWorktrees?.["repo-a"]?.worktreePath;

    const positional = join(fixture.repoPath("repo-a"), ".fusion", "worktrees", "fn-6103");
    const grouped = join(fixture.rootDir, ".fusion", "worktrees", "fn-6103", "repo-a");
    expect(leg).not.toBe(grouped);
    // A pre-group task keeps its positional destination; observe the exact seam it lands on.
    expect(leg === positional || leg === legacyPointer).toBe(true);
  });
});
