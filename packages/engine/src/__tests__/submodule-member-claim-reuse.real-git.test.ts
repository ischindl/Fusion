/*
FNXC:WorkspaceRootMember 2026-12-10-23:52 (RUFU-568):
Symptom-based acceptance for the saneca SANE-480 incident. A workspace member that is a REAL
submodule of the root repository can hold the task's working branch as a live registered
worktree at the primary checkout's submodule path (the production claim carried 22
task-attributed commits, including the card's own safety fix). Before RUFU-568 acquisition
fell through to `git worktree add`, git refused with "Branch ... is already checked out at
<submodule path>", and the refusal framed the lane as unregistered foreign residue while the
parent branch showed zero commits (a submodule pointer bump) — a lane, not a phantom.

Real git is required: the invariant under test is git's own per-registry branch exclusivity,
which an in-memory git fake would answer however the test authors it (the same lesson
RUFU-390's suite recorded). Everything not git-shaped stays a narrow seam (FN-5048).
*/
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { Settings, Task, TaskStore } from "@fusion/core";
import { resolveWorkspaceRepoWorktreePath, resolveWorkspaceTaskWorktreeDir } from "@fusion/core";
import { ActiveSessionRegistry } from "../agents/active-session-registry.js";
import { acquireWorkspaceRepoWorktree } from "../worktree/worktree-acquisition.js";

function git(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

const hasGit = (() => {
  try {
    git(process.cwd(), "git --version");
    return true;
  } catch {
    return false;
  }
})();

const describeIfGit = hasGit ? describe : describe.skip;

/**
 * Minimal in-memory TaskStore covering exactly what the reuse path touches: the key-merging entry
 * write, `logEntry`, and the `getTask` re-read — plus a `recordRunAuditEvent` capture so the audit
 * assertion has a sink present (the bounded seam tolerates an absent one, which would make the
 * audit assertion vacuous).
 */
function makeFakeStore(initial: Task): { store: TaskStore; current: () => Task; logs: string[]; auditEvents: Array<Record<string, unknown>> } {
  let current = initial;
  const logs: string[] = [];
  const auditEvents: Array<Record<string, unknown>> = [];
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
    async logEntry(_id: string, message: string): Promise<void> {
      logs.push(message);
    },
    async getTask(id: string): Promise<Task | null> {
      return id === current.id ? current : null;
    },
    recordRunAuditEvent(event: Record<string, unknown>): void {
      auditEvents.push(event);
    },
  } as unknown as TaskStore;
  return { store, current: () => current, logs, auditEvents };
}

const SETTINGS: Partial<Settings> = {
  commitMsgHookEnabled: false,
  taskPrefix: "FN",
  taskAttributionTrailerNames: ["Fusion-Task-Id"],
};

/**
 * Root repository with a REGISTERED, INITIALIZED submodule member plus (optionally) a claim
 * worktree of the submodule repository at the primary checkout's submodule path holding the
 * task's working branch with one task-attributed commit — the saneca SANE-480 claim shape.
 */
async function createSubmoduleFixture(taskId: string, options: { withClaimWorktree: boolean }) {
  const rootDir = await mkdtemp(join(tmpdir(), "fusion-submod-root-"));
  git(rootDir, "git init -b main");
  git(rootDir, "git config user.email test@example.com");
  git(rootDir, "git config user.name Test");
  writeFileSync(join(rootDir, "README.md"), "# root\n", "utf8");
  git(rootDir, "git add README.md && git commit -m 'seed root'");

  // A separate source repository registered as the submodule (local file protocol needs an allow).
  const sourceDir = await mkdtemp(join(tmpdir(), "fusion-submod-source-"));
  git(sourceDir, "git init -b main");
  git(sourceDir, "git config user.email test@example.com");
  git(sourceDir, "git config user.name Test");
  writeFileSync(join(sourceDir, "FILE.md"), "# sub source\n", "utf8");
  git(sourceDir, "git add FILE.md && git commit -m 'seed sub source'");

  git(rootDir, `git -c protocol.file.allow=always submodule add ${JSON.stringify(sourceDir)} lager-manager`);
  git(rootDir, "git add .gitmodules && git commit -m 'register submodule'");
  const subDir = join(rootDir, "lager-manager");
  // The submodule clone carries no local identity; the claim commit needs one.
  git(subDir, "git config user.email test@example.com");
  git(subDir, "git config user.name Test");

  // The production claim: a worktree of the SUBMODULE repository at the submodule path, holding
  // the task branch with a Fusion-Task-Id-trailered commit (the only copy of the safety fix).
  const claimDir = join(subDir, ".fusion", "worktrees", taskId.toLowerCase());
  if (options.withClaimWorktree) {
    git(subDir, `git worktree add -b ${JSON.stringify(`fusion/${taskId.toLowerCase()}`)} ${JSON.stringify(claimDir)} main`);
    writeFileSync(join(claimDir, "SAFETY.md"), "# safety fix\n", "utf8");
    git(claimDir, "git add SAFETY.md && git commit -m 'safety\n\nFusion-Task-Id: " + taskId + "'");
  }

  return {
    rootDir: await realpath(rootDir),
    sourceDir: await realpath(sourceDir),
    subDir: await realpath(subDir),
    // The claim dir only exists when the fixture created one; realpath stays best-effort.
    claimDir: existsSync(claimDir) ? await realpath(claimDir) : claimDir,
    cleanup: () => {
      try { rmSync(rootDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best-effort temp cleanup */ }
      try { rmSync(sourceDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best-effort temp cleanup */ }
    },
  };
}

function makeTask(taskId: string, worktreePath: string): Task {
  return {
    id: taskId,
    title: "submodule member task",
    description: "workspace task",
    status: "in-progress",
    branch: `fusion/${taskId.toLowerCase()}`,
    workspaceWorktrees: {
      "lager-manager": { worktreePath, branch: `fusion/${taskId.toLowerCase()}`, baseBranch: "main" },
    },
  } as unknown as Task;
}

describeIfGit("acquireWorkspaceRepoWorktree — a submodule member whose branch is claimed at the submodule path", { timeout: 60_000 }, () => {
  let fixture: Awaited<ReturnType<typeof createSubmoduleFixture>> | undefined;

  afterEach(() => {
    fixture?.cleanup();
    fixture = undefined;
  });

  it("repoints the member claim instead of refusing; raw git worktree add really refuses first", async () => {
    const taskId = "FN-9201";
    fixture = await createSubmoduleFixture(taskId, { withClaimWorktree: true });
    const workingBranch = `fusion/${taskId.toLowerCase()}`;
    const lanePath = resolveWorkspaceRepoWorktreePath(
      resolveWorkspaceTaskWorktreeDir(fixture.rootDir, SETTINGS, taskId),
      "lager-manager",
    );

    // (a) The pre-fix failure condition is genuinely reproducible in this fixture: the submodule's
    // own registry refuses a second worktree of the branch at the lane path. (Raw git words this
    // "already used by worktree at"; the production sentence's "is already checked out at" prefix
    // is Fusion's own builder over this same refusal — both name the same live claim.)
    let refusal = "";
    try {
      git(fixture.subDir, `git worktree add ${JSON.stringify(lanePath)} ${JSON.stringify(workingBranch)}`);
    } catch (err) {
      refusal = String((err as Error).message ?? err);
    }
    expect(refusal).toMatch(/already (used by worktree|checked out) at/);

    const beforeClaims = git(fixture.subDir, "git worktree list --porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length;
    const { store, current, logs, auditEvents } = makeFakeStore(makeTask(taskId, lanePath));

    // (b) After the fix, acquisition repoints the member entry at the live holder.
    const result = await acquireWorkspaceRepoWorktree({
      repoRelPath: "lager-manager",
      workspaceRootDir: fixture.rootDir,
      task: current(),
      store,
      settings: SETTINGS,
      registry: new ActiveSessionRegistry(),
      worktreePath: lanePath,
    });

    expect(result).toMatchObject({ worktreePath: fixture.claimDir, branch: workingBranch, alreadyAcquired: true });
    expect(current().workspaceWorktrees?.["lager-manager"]?.worktreePath).toBe(fixture.claimDir);
    // The lane, not a phantom: the claim's own task-attributed commit is reachable at the holder.
    expect(readFileSync(join(result.worktreePath, "SAFETY.md"), "utf8")).toContain("# safety fix");
    // The superseded lane path is named in the log sentence.
    expect(logs.some((line) => line.includes(lanePath) && line.includes("repointing the member entry"))).toBe(true);
    // No second worktree of the submodule repository was created.
    const afterClaims = git(fixture.subDir, "git worktree list --porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length;
    expect(afterClaims).toBe(beforeClaims);
    // Audit: the reused mutation type with the member-claim outcome and the ids-only metadata.
    const reused = auditEvents.filter((event) => event.mutationType === "worktree:workspace-root-member-reused");
    expect(reused.length).toBe(1);
    expect(reused[0]).toMatchObject({
      domain: "git",
      target: "lager-manager",
      metadata: { taskId, repoRelPath: "lager-manager", outcome: "reused-member-claim" },
    });
  });

  it("repoints an uninitialized submodule member that resolves through the parent to the registry's live holder", async () => {
    const taskId = "FN-9202";
    fixture = await createSubmoduleFixture(taskId, { withClaimWorktree: false });
    const workingBranch = `fusion/${taskId.toLowerCase()}`;

    // Uninitialized: the member directory has no git dir of its own, so git resolves it THROUGH
    // the parent and the parent's registry answers any holder lookup (sharesRootCommonDir shape).
    rmSync(fixture.subDir, { recursive: true, force: true, maxRetries: 3 });
    mkdirSync(fixture.subDir, { recursive: true });
    // The live holder of the branch lives in the resolved (parent) registry.
    const holderDir = join(fixture.rootDir, ".fusion", "worktrees", taskId.toLowerCase());
    git(fixture.rootDir, `git worktree add -b ${JSON.stringify(workingBranch)} ${JSON.stringify(holderDir)} main`);

    const lanePath = resolveWorkspaceRepoWorktreePath(
      resolveWorkspaceTaskWorktreeDir(fixture.rootDir, SETTINGS, taskId),
      "lager-manager",
    );
    const { store, current, logs, auditEvents } = makeFakeStore(makeTask(taskId, lanePath));

    const result = await acquireWorkspaceRepoWorktree({
      repoRelPath: "lager-manager",
      workspaceRootDir: fixture.rootDir,
      task: current(),
      store,
      settings: SETTINGS,
      registry: new ActiveSessionRegistry(),
      worktreePath: lanePath,
    });

    expect(result).toMatchObject({ worktreePath: await realpath(holderDir), branch: workingBranch, alreadyAcquired: true });
    expect(current().workspaceWorktrees?.["lager-manager"]?.worktreePath).toBe(await realpath(holderDir));
    expect(logs.some((line) => line.includes("is the workspace root repository"))).toBe(true);
    expect(auditEvents.some((event) => event.mutationType === "worktree:workspace-root-member-reused")).toBe(true);
  });

  it("does not repoint to a dead registered holder; the existing refusal/fall-through behavior is preserved", async () => {
    const taskId = "FN-9203";
    fixture = await createSubmoduleFixture(taskId, { withClaimWorktree: true });
    const workingBranch = `fusion/${taskId.toLowerCase()}`;

    // The registered holder path is gone: the registry still names it, but the existsSync filter
    // refuses the repoint (dead-registration adoption is RUFU-561's scope, never this arm's).
    rmSync(fixture.claimDir, { recursive: true, force: true, maxRetries: 3 });

    const lanePath = resolveWorkspaceRepoWorktreePath(
      resolveWorkspaceTaskWorktreeDir(fixture.rootDir, SETTINGS, taskId),
      "lager-manager",
    );
    const { store, current, logs, auditEvents } = makeFakeStore(makeTask(taskId, lanePath));

    let result: Awaited<ReturnType<typeof acquireWorkspaceRepoWorktree>> | undefined;
    try {
      result = await acquireWorkspaceRepoWorktree({
        repoRelPath: "lager-manager",
        workspaceRootDir: fixture.rootDir,
        task: current(),
        store,
        settings: SETTINGS,
        registry: new ActiveSessionRegistry(),
        worktreePath: lanePath,
      });
    } catch {
      // The pre-RUFU-568 refusal (branch still registered at the dead path) is a preserved
      // fall-through behavior; RUFU-561 owns its adoption, not this arm's repoint.
    }

    expect(result?.worktreePath).not.toBe(fixture.claimDir);
    expect(current().workspaceWorktrees?.["lager-manager"]?.worktreePath).not.toBe(fixture.claimDir);
    expect(logs.some((line) => line.includes("repointing the member entry"))).toBe(false);
    expect(auditEvents.some((event) => event.mutationType === "worktree:workspace-root-member-reused")).toBe(false);
    // The dead path never exists, so no surface may render it as a holder.
    expect(existsSync(fixture.claimDir)).toBe(false);
  });
});