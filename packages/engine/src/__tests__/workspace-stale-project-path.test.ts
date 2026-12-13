/*
FNXC:WorkspacePathMigration 2026-12-12-22:59 (RUFU-569):
The saneca reproduction, against REAL git: a project path migration (/old/project -> /new/project)
left every persisted `task.workspaceWorktrees.*.worktreePath` pointing into the abandoned root while
the project record answers for the new one. Live cards refused every phase with
`workspace-member-worktree-missing:<member>` because `existsSync` on the still-readable old path made
the graph node's acquire trigger conclude "checkout exists", so the repair could never run.

Real git is required because the invariant under test is a path-shape and worktree-registration fact
that an in-memory fake answers however the test authors it (the same discipline
workspace-root-member-acquire.test.ts states). Everything not git-shaped stays a narrow seam: the
in-memory TaskStore covers exactly the key-merging entry write, the log, the getTask re-read, and the
bounded audit sink.

The rules this suite pins (the operator's requirements, verbatim):
- The fix rewrites the PERSISTED PATH, never the filesystem: nothing under the OLD root is deleted,
  moved, pruned, or `git worktree remove`d — deletion there is an operator decision made after the
  rows are repointed.
- `branch`, `baseCommitSha`, and `landedSha` stay byte-identical: a stale path is never evidence a
  branch is phantom (SANE-480 — zero commits over a parent in ONE member says nothing about siblings).
- The repair is idempotent: a second acquisition sees an in-root entry and reuses it without a second
  log line or a second audit row.
- `repo-root-missing` (the member clone absent under the CURRENT root) never becomes a fresh acquire
  request — RUFU-379's self-sustaining loop; that class belongs to RUFU-567.
*/
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { RunAuditEventInput, Settings, Task, TaskStore } from "@fusion/core";
import { ActiveSessionRegistry } from "../agents/active-session-registry.js";
import { acquireWorkspaceTaskWorktrees } from "../worktree/worktree-acquisition.js";
import { captureWorkspaceReviewEvidence } from "../worktree/workspace-review-evidence.js";

function git(cwd: string, command: string): string {
  return execSync(`git ${command}`, { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

const hasGit = (() => {
  try {
    git(process.cwd(), "--version");
    return true;
  } catch {
    return false;
  }
})();

const describeIfGit = hasGit ? describe : describe.skip;

/**
 * Minimal in-memory TaskStore covering exactly what the repair path touches: the key-merging entry
 * write, `logEntry`, the `getTask` re-read the caller performs after each repository, and the bounded
 * audit sink (`recordRunAuditEvent`) so the emission is countable.
 */
function makeFakeStore(initial: Task): { store: TaskStore; current: () => Task; logs: Array<[string, string | undefined]>; auditRows: RunAuditEventInput[] } {
  let current = initial;
  const logs: Array<[string, string | undefined]> = [];
  const auditRows: RunAuditEventInput[] = [];
  const store = {
    async updateTask(_id: string, patch: Partial<Task>): Promise<void> {
      current = { ...current, ...patch };
    },
    async mergeWorkspaceWorktreeEntry(
      _id: string,
      repoRelPath: string,
      patch: Partial<NonNullable<Task["workspaceWorktrees"]>[string]>
        | ((freshTask: Task) => Promise<Partial<NonNullable<Task["workspaceWorktrees"]>[string]>>),
    ): Promise<Task> {
      const merged = typeof patch === "function" ? await patch(current) : patch;
      current = {
        ...current,
        workspaceWorktrees: {
          ...(current.workspaceWorktrees ?? {}),
          [repoRelPath]: { ...(current.workspaceWorktrees?.[repoRelPath] as object), ...merged } as NonNullable<Task["workspaceWorktrees"]>[string],
        },
      };
      return current;
    },
    async logEntry(_id: string, message: string, detail?: string): Promise<void> {
      logs.push([message, detail]);
    },
    async getTask(id: string): Promise<Task | null> {
      return id === current.id ? current : null;
    },
    recordRunAuditEvent(input: RunAuditEventInput): void {
      auditRows.push(input);
    },
  } as unknown as TaskStore;
  return { store, current: () => current, logs, auditRows };
}

const SETTINGS: Partial<Settings> = {
  commitMsgHookEnabled: false,
  taskPrefix: "FN",
  taskAttributionTrailerNames: ["Fusion-Task-Id"],
};

function initRepo(dir: string, label: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init -b main");
  git(dir, "config user.email test@example.com");
  git(dir, "config user.name Test");
  writeFileSync(join(dir, "README.md"), `# ${label}\n`);
  git(dir, "add README.md");
  git(dir, `commit -m 'seed ${label}'`);
  return git(dir, "rev-parse HEAD");
}

interface MigrationFixture {
  oldRoot: string;
  newRoot: string;
  oldWorktree: string;
  oldWorktreeTip: string;
  baseSha: string;
  cleanup: () => void;
}

/**
 * The measured saneca shape, minimised: the OLD root holds a member repository plus the task worktree
 * on `fusion/<task>` carrying one commit; the NEW root holds an INDEPENDENT CLONE of the same member
 * repo carrying the same branch (SANE-480: the branch's real work lives in the new location, and a
 * stale pointer must never be read as phantom-branch evidence).
 */
async function createMigrationFixture(taskId: string, member = "member"): Promise<MigrationFixture> {
  const oldRoot = await mkdtemp(join(tmpdir(), "fusion-rufu569-old-"));
  const newRoot = await mkdtemp(join(tmpdir(), "fusion-rufu569-new-"));
  const cleanup = () => {
    for (const dir of [oldRoot, newRoot]) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best-effort temp cleanup */ }
    }
  };

  const oldMember = join(oldRoot, member);
  const baseSha = initRepo(oldMember, member);
  const oldWorktree = join(oldRoot, ".fusion", "worktrees", taskId.toLowerCase(), member);
  git(oldMember, `worktree add -b ${JSON.stringify(`fusion/${taskId.toLowerCase()}`)} ${JSON.stringify(oldWorktree)} main`);
  writeFileSync(join(oldWorktree, "work.txt"), "old work\n");
  git(oldWorktree, "add work.txt");
  git(oldWorktree, "commit -m 'old member work'");
  const oldWorktreeTip = git(oldWorktree, "rev-parse HEAD");

  // The NEW root is not a rename of the old one: an independent clone carrying the same branch.
  // The branch is created at main's tip so the clone carries NO stranded commits: the phantom-branch
  // guard refuses an unregistered branch with commits that belong nowhere, and this fixture's subject
  // is the PATH migration, not branch attribution (which owns its own cards).
  git(newRoot, `clone -b main ${JSON.stringify(oldMember)} ${JSON.stringify(member)}`);
  const newMember = join(newRoot, member);
  git(newMember, `branch ${JSON.stringify(`fusion/${taskId.toLowerCase()}`)} main`);

  return {
    oldRoot: await realpath(oldRoot),
    newRoot: await realpath(newRoot),
    oldWorktree: await realpath(oldWorktree),
    oldWorktreeTip,
    baseSha,
    cleanup,
  };
}

function staleTask(taskId: string, fixture: MigrationFixture, member = "member"): Task {
  return {
    id: taskId,
    title: "stale project-path migration",
    description: "workspace task whose member path survived the old root",
    column: "in-progress",
    status: "in-progress",
    branch: `fusion/${taskId.toLowerCase()}`,
    repositoryScope: { state: "confirmed", repositories: [member], revision: 1, confirmedBy: "workspace", confirmedAt: new Date().toISOString() },
    workspaceWorktrees: {
      [member]: {
        worktreePath: fixture.oldWorktree,
        branch: `fusion/${taskId.toLowerCase()}`,
        baseCommitSha: fixture.baseSha,
      },
    },
  } as unknown as Task;
}

describeIfGit("acquireWorkspaceTaskWorktrees — a stale member path after a project path migration", { timeout: 120_000 }, () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best-effort temp cleanup */ }
    }
  });

  it("classifies the stale entry as the named stale class, not member-worktree-missing", async () => {
    const fixture = await createMigrationFixture("FN-9500");
    dirs.push(fixture.oldRoot, fixture.newRoot);
    const task = staleTask("FN-9500", fixture);

    // The evidence lane decides the persisted path against the CURRENT root: the named stale class,
    // never `workspace-member-worktree-missing:<member>` (the per-card git problem that sent operators
    // into hand-materialising directories in a doomed tree).
    await expect(captureWorkspaceReviewEvidence({ task, workspaceRootDir: fixture.newRoot, settings: {} }))
      .rejects.toMatchObject({
        name: "WorkspaceMemberEvidenceError",
        reasonCode: "member-worktree-outside-project",
        classification: "workspace-member-worktree-outside-project:member",
      });
  });

  it("rewrites the entry to the current-root-derived path in the acquiring transaction and keeps the branch facts byte-identical", async () => {
    const fixture = await createMigrationFixture("FN-9501");
    dirs.push(fixture.oldRoot, fixture.newRoot);
    const task = staleTask("FN-9501", fixture);
    const { store, current, logs, auditRows } = makeFakeStore(task);

    const result = await acquireWorkspaceTaskWorktrees({
      workspaceConfig: { repos: ["member"] },
      workspaceRootDir: fixture.newRoot,
      task: current(),
      store,
      settings: SETTINGS,
      registry: new ActiveSessionRegistry(),
    });

    const entry = result.task.workspaceWorktrees?.member;
    const derivedPath = join(fixture.newRoot, ".fusion", "worktrees", "fn-9501", "member");
    // The location moved; the branch facts did not.
    expect(entry?.worktreePath).toBe(derivedPath);
    expect(entry?.branch).toBe("fusion/fn-9501");
    expect(entry?.baseCommitSha).toBe(fixture.baseSha);
    expect(existsSync(derivedPath)).toBe(true);
    // The task branch's real work was adopted: the derived checkout carries the branch.
    expect(git(derivedPath, "rev-parse --abbrev-ref HEAD")).toBe("fusion/fn-9501");
    // The repair is named on the card, quoting old -> derived.
    expect(logs.some(([message, detail]) => message.includes("stale project-path migration") && detail?.includes(fixture.oldWorktree))).toBe(true);
    // Exactly one audit row on the EXISTING event with the new closed source; no paths in the row.
    const pinRows = auditRows.filter((row) => row.mutationType === "worktree:pin-rederived");
    expect(pinRows).toHaveLength(1);
    expect(pinRows[0]).toMatchObject({ target: "member", metadata: { taskId: "FN-9501", source: "workspace-member-acquire" } });
    expect(JSON.stringify(pinRows[0])).not.toContain(fixture.oldRoot);
    expect(JSON.stringify(pinRows[0])).not.toContain(derivedPath);

    /*
    OLD-TREE PRESERVATION: the fix rewrites the persisted path, never the filesystem. Nothing under the
    old root is deleted, moved, pruned, or `git worktree remove`d — that is an operator decision made
    after the rows are repointed.
    */
    expect(existsSync(fixture.oldWorktree)).toBe(true);
    expect(readFileSync(join(fixture.oldWorktree, "work.txt"), "utf8")).toBe("old work\n");
    expect(git(fixture.oldWorktree, "rev-parse HEAD")).toBe(fixture.oldWorktreeTip);
    expect(git(join(fixture.oldRoot, "member"), "worktree list --porcelain")).toContain(fixture.oldWorktree);
  });

  it("is idempotent: a second acquisition reuses the repaired entry with no second log line or audit row", async () => {
    const fixture = await createMigrationFixture("FN-9502");
    dirs.push(fixture.oldRoot, fixture.newRoot);
    const task = staleTask("FN-9502", fixture);
    const { store, current, logs, auditRows } = makeFakeStore(task);

    await acquireWorkspaceTaskWorktrees({
      workspaceConfig: { repos: ["member"] },
      workspaceRootDir: fixture.newRoot,
      task: current(),
      store,
      settings: SETTINGS,
      registry: new ActiveSessionRegistry(),
    });
    const repairLogsAfterFirst = logs.filter(([message]) => message.includes("stale project-path migration")).length;
    const pinRowsAfterFirst = auditRows.filter((row) => row.mutationType === "worktree:pin-rederived").length;
    expect(repairLogsAfterFirst).toBe(1);
    expect(pinRowsAfterFirst).toBe(1);

    await acquireWorkspaceTaskWorktrees({
      workspaceConfig: { repos: ["member"] },
      workspaceRootDir: fixture.newRoot,
      task: current(),
      store,
      settings: SETTINGS,
      registry: new ActiveSessionRegistry(),
    });
    // The repaired entry is in-root: reuse, never a second repair.
    expect(logs.filter(([message]) => message.includes("stale project-path migration"))).toHaveLength(1);
    expect(auditRows.filter((row) => row.mutationType === "worktree:pin-rederived")).toHaveLength(1);
    expect(current().workspaceWorktrees?.member?.worktreePath).toBe(join(fixture.newRoot, ".fusion", "worktrees", "fn-9502", "member"));
  });

  it("repairs only the stale entries in a mixed map and leaves the fresh in-root entry untouched", async () => {
    const fixture = await createMigrationFixture("FN-9503", "member-a");
    dirs.push(fixture.oldRoot, fixture.newRoot);
    // A second member whose entry is already fresh: a registered worktree at the derived path.
    const memberB = join(fixture.newRoot, "member-b");
    initRepo(memberB, "member-b");
    const freshPath = join(fixture.newRoot, ".fusion", "worktrees", "fn-9503", "member-b");
    git(memberB, `worktree add -b ${JSON.stringify("fusion/fn-9503")} ${JSON.stringify(freshPath)} main`);

    const task = staleTask("FN-9503", fixture, "member-a");
    task.workspaceWorktrees!["member-b"] = {
      worktreePath: freshPath,
      branch: "fusion/fn-9503",
      baseCommitSha: git(memberB, "rev-parse HEAD"),
    };
    task.repositoryScope = { state: "confirmed", repositories: ["member-a", "member-b"], revision: 1, confirmedBy: "workspace", confirmedAt: new Date().toISOString() };
    const { store, current, logs, auditRows } = makeFakeStore(task);

    const result = await acquireWorkspaceTaskWorktrees({
      workspaceConfig: { repos: ["member-a", "member-b"] },
      workspaceRootDir: fixture.newRoot,
      task: current(),
      store,
      settings: SETTINGS,
      registry: new ActiveSessionRegistry(),
    });

    // The stale entry moved to the current-root-derived path; the fresh entry kept its location.
    expect(result.task.workspaceWorktrees?.["member-a"]?.worktreePath).toBe(join(fixture.newRoot, ".fusion", "worktrees", "fn-9503", "member-a"));
    expect(result.task.workspaceWorktrees?.["member-b"]?.worktreePath).toBe(freshPath);
    // One repair, one row — the fresh entry never entered the repair vocabulary.
    expect(logs.filter(([message]) => message.includes("stale project-path migration"))).toHaveLength(1);
    expect(auditRows.filter((row) => row.mutationType === "worktree:pin-rederived")).toHaveLength(1);
    // The old tree survived untouched.
    expect(existsSync(fixture.oldWorktree)).toBe(true);
  });

  it("never treats repo-root-missing as a repair: the member clone absent under the current root is not newly acquireable", async () => {
    const fixture = await createMigrationFixture("FN-9504");
    dirs.push(fixture.oldRoot, fixture.newRoot);
    // A root WITHOUT the member clone: the verdict ladder decides repo-root-missing first.
    const emptyRoot = await mkdtemp(join(tmpdir(), "fusion-rufu569-empty-"));
    dirs.push(emptyRoot);
    const task = staleTask("FN-9504", fixture);
    const { store, current, logs, auditRows } = makeFakeStore(task);

    await acquireWorkspaceTaskWorktrees({
      workspaceConfig: { repos: ["member"] },
      workspaceRootDir: emptyRoot,
      task: current(),
      store,
      settings: SETTINGS,
      registry: new ActiveSessionRegistry(),
    }).catch(() => {
      /*
      The bounded RUFU-379 terminal state may park the card; that park is today's behaviour for a
      non-re-acquirable member and is NOT what this assertion is about. What must never happen is the
      repair vocabulary firing over a clone that is not there (RUFU-567 owns that class).
      */
    });

    expect(logs.filter(([message]) => message.includes("stale project-path migration"))).toHaveLength(0);
    expect(auditRows.filter((row) => row.mutationType === "worktree:pin-rederived")).toHaveLength(0);
    // The entry was never rewritten: the stale path survives as-is for RUFU-567's lane to handle.
    expect(current().workspaceWorktrees?.member?.worktreePath).toBe(fixture.oldWorktree);
    expect(existsSync(fixture.oldWorktree)).toBe(true);
  });
});