/*
FNXC:WorkspaceMemberIdentity 2026-11-12-03:30 (RUFU-379):
Real-git regression suite for the gitlink-shaped workspace member. The natural reproducer left the
production project when saneca was restructured into three ordinary clones, so this file plus
`_workspace-gitlink-fixture.ts` is the ONLY thing that can prove the invariant. Real git is mandatory:
an in-memory git fake answers `--show-toplevel` and `worktree list` however the author writes it, which
is precisely how this class survived every existing suite.

Section 1 (fixture self-test) asserts the substrate is what it claims to be BEFORE any fix is credited
to it. Section 2+ drive `acquireWorkspaceRepoWorktree` through the enumerated data states.

A `describeIfGit` skip must never masquerade as coverage, so `fixturesBuilt` counts fixtures that
actually completed and the final test asserts it is non-zero.
*/
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Settings, Task, TaskStore } from "@fusion/core";
import { ActiveSessionRegistry } from "../agents/active-session-registry.js";
import { acquireWorkspaceRepoWorktree, WorkspaceMemberBlockedError } from "../worktree/worktree-acquisition.js";
import {
  createWorkspaceGitlinkFixture,
  hasGit,
  readIfExists,
  treeEntryMode,
  type WorkspaceGitlinkFixture,
} from "./_workspace-gitlink-fixture.js";

const describeIfGit = hasGit ? describe : describe.skip;

let fixturesBuilt = 0;

describeIfGit("gitlink workspace fixture — the substrate this card proves against", { timeout: 120_000 }, () => {
  let fixture: WorkspaceGitlinkFixture | undefined;

  afterEach(() => {
    fixture?.cleanup();
    fixture = undefined;
  });

  it("records the member as a mode-160000 gitlink rather than a plain directory", async () => {
    fixture = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;

    expect(treeEntryMode(fixture.rootDir, fixture.member)).toBe("160000");
    // A path that is not in the tree has no mode at all: the probe distinguishes, it does not guess.
    expect(treeEntryMode(fixture.rootDir, "not-in-the-tree")).toBe("");
  });

  it("models the drift as a gitlink/HEAD disagreement, not as a missing directory", async () => {
    fixture = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = fixture.createTaskWorktree("FN-9300");
    fixture.materializeMember(worktreeDir);
    const memberPath = join(worktreeDir, fixture.member);

    expect(fixture.memberHeadSha(worktreeDir)).toBe(fixture.recordedGitlinkSha());
    // In sync: `git submodule status` prefixes the sha with a space, never '+'.
    expect(fixture.git(worktreeDir, "git submodule status").trim()).not.toMatch(/^\+/);

    const driftedSha = fixture.advanceMemberCheckout(worktreeDir);

    // The disagreement the production log described...
    expect(driftedSha).not.toBe(fixture.recordedGitlinkSha());
    expect(fixture.git(worktreeDir, "git submodule status").trim()).toMatch(/^\+/);
    expect(fixture.git(worktreeDir, "git status --porcelain")).toContain(`M ${fixture.member}`);
    // ...while the member directory is populated and answers `status` cleanly with rc=0.
    expect(existsSync(memberPath)).toBe(true);
    expect(fixture.git(memberPath, "git status --porcelain")).toBe("");
  });

  it("leaves the member's own administration unable to answer for the checkout", async () => {
    fixture = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = fixture.createTaskWorktree("FN-9301");
    fixture.materializeMember(worktreeDir);
    const memberPath = join(worktreeDir, fixture.member);

    // The `.git` is a pointer into the enclosing superproject's per-worktree administration - the exact
    // production shape (`.../.git/worktrees/<worktree>/modules/<member>`).
    const adminDir = fixture.git(memberPath, "git rev-parse --absolute-git-dir");
    expect(adminDir).toContain("modules");
    expect(adminDir).toContain(fixture.member);

    // The administration the remembered probe is handed (the ROOT checkout's member) lists only its own
    // admin directory, so it can never list the task's member checkout. This is the measured defect.
    const rootMemberRegistrations = fixture
      .git(fixture.rootMemberPath, "git worktree list --porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length));
    expect(rootMemberRegistrations).not.toContain(memberPath);
  });

  it("distinguishes an uninitialized gitlink member from RUFU-390's phantom only by the tree mode", async () => {
    fixture = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = fixture.createTaskWorktree("FN-9302");
    // A fresh superproject worktree leaves the gitlink member present but EMPTY.
    expect(existsSync(join(worktreeDir, fixture.member))).toBe(true);

    // Its toplevel walks up to the superproject worktree: identical to a phantom member's answer.
    expect(fixture.git(join(worktreeDir, fixture.member), "git rev-parse --show-toplevel")).toBe(worktreeDir);

    // Only the tree entry mode separates the two shapes.
    expect(treeEntryMode(worktreeDir, fixture.member)).toBe("160000");
    expect(treeEntryMode(worktreeDir, ".fusion")).toBe("");
  });

  it("registers a nested holder that a prune aimed at another parent cannot see", async () => {
    fixture = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const nestedPath = fixture.registerNestedHolder("FN-9303", "main");
    const registrations = fixture
      .git(fixture.rootDir, "git worktree list --porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length));
    expect(registrations).toContain(nestedPath);
  });

  it("actually built fixtures, so a describeIfGit skip cannot masquerade as coverage", () => {
    expect(fixturesBuilt).toBeGreaterThan(0);
  });
});

/*
FNXC:WorkspaceMemberIdentity 2026-11-12-03:26 (RUFU-379):
Acquisition-level proof. The unit seam can be green while the caller still asks the old question, so
this drives the real `acquireWorkspaceRepoWorktree` and asserts the two observable facts the card owner
would notice: the `is missing/unusable` sentence is not written for a drifted-but-healthy member, and a
second dispatch of the same card does not create a second worktree - which is what "loops forever"
means on a board.
*/
const ACQUIRE_SETTINGS: Partial<Settings> = {
  commitMsgHookEnabled: false,
  taskPrefix: "FN",
  taskAttributionTrailerNames: ["Fusion-Task-Id"],
};

/** Minimal in-memory TaskStore covering what remembered-member reuse and the park touch. */
function makeAcquireFakeStore(initial: Task): {
  store: TaskStore;
  current: () => Task;
  logs: string[];
  auditRows: Array<{ mutationType: string; metadata: Record<string, unknown> }>;
} {
  let current = initial;
  const logs: string[] = [];
  const auditRows: Array<{ mutationType: string; metadata: Record<string, unknown> }> = [];
  const store = {
    async updateTask(_id: string, patch: Partial<Task>): Promise<void> {
      current = { ...current, ...patch };
      /*
      FNXC:WorkspaceMemberIdentity 2026-11-12-04:28 (RUFU-379):
      The one store behaviour the park's episode bound depends on: `sourceMetadataPatch` merges at KEY
      level in `task-update.ts`. A fake that only spread the patch would leave `sourceMetadata` invisible
      to the next dispatch, and the bounded-park assertions below would then be measuring the fake.
      */
      const patchRecord = patch as Record<string, unknown>;
      const metadataPatch = patchRecord.sourceMetadataPatch;
      if (metadataPatch === null) current = { ...current, sourceMetadata: undefined };
      else if (metadataPatch && typeof metadataPatch === "object") {
        current = {
          ...current,
          sourceMetadata: {
            ...((current.sourceMetadata as Record<string, unknown>) ?? {}),
            ...(metadataPatch as Record<string, unknown>),
          },
        };
      }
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
          [repoRelPath]: {
            ...(current.workspaceWorktrees?.[repoRelPath] as object),
            ...merged,
          } as NonNullable<Task["workspaceWorktrees"]>[string],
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
    async recordRunAuditEvent(input: { mutationType: string; metadata?: Record<string, unknown> }): Promise<void> {
      auditRows.push({ mutationType: input.mutationType, metadata: input.metadata ?? {} });
    },
  } as unknown as TaskStore;
  return { store, current: () => current, logs, auditRows };
}

describeIfGit("acquireWorkspaceRepoWorktree - a gitlink member that merely drifted", { timeout: 120_000 }, () => {
  let fixture: WorkspaceGitlinkFixture | undefined;

  afterEach(() => {
    fixture?.cleanup();
    fixture = undefined;
  });

  async function acquireMember(taskId: string, store: TaskStore, task: Task, memberPath: string) {
    return acquireWorkspaceRepoWorktree({
      repoRelPath: fixture!.member,
      workspaceRootDir: fixture!.rootDir,
      task,
      store,
      settings: ACQUIRE_SETTINGS,
      registry: new ActiveSessionRegistry(),
      worktreePath: memberPath,
    });
  }

  it("reuses a member that sits BEHIND the recorded gitlink by syncing it, and writes no missing/unusable sentence", async () => {
    fixture = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const taskId = "FN-9500";
    const worktreeDir = fixture.createTaskWorktree(taskId);
    fixture.materializeMember(worktreeDir);
    // The base branch moved: the superproject now records a newer member commit than the one checked out.
    const moved = fixture.advanceRecordedGitlinkForward(worktreeDir);
    const memberPath = fixture.memberWorktreePath(taskId);

    const registrationsBefore = fixture.worktreeCount(fixture.rootDir);
    const task = {
      id: taskId,
      title: "gitlink drift",
      description: "workspace task",
      status: "in-progress",
      branch: `fusion/${taskId.toLowerCase()}`,
      worktree: worktreeDir,
      workspaceWorktrees: {
        [fixture.member]: {
          worktreePath: memberPath,
          branch: `fusion/${taskId.toLowerCase()}`,
          baseBranch: "main",
          baseCommitSha: moved.from,
        },
      },
    } as unknown as Task;
    const { store, current, logs } = makeAcquireFakeStore(task);

    const result = await acquireMember(taskId, store, current(), memberPath);

    // The checkout is served from where it already is, and the drift was repaired rather than reported.
    expect(result).toMatchObject({ worktreePath: memberPath, alreadyAcquired: true });
    expect(fixture.memberHeadSha(worktreeDir)).toBe(moved.to);
    expect(moved.from).not.toBe(moved.to);
    // The pivotal assertion: the sentence that started the loop is not written at all.
    expect(logs.some((line) => line.includes("is no longer usable"))).toBe(false);
    expect(current().workspaceWorktrees?.[fixture.member]?.worktreePath).toBe(memberPath);
    expect(fixture.worktreeCount(fixture.rootDir)).toBe(registrationsBefore);
  });

  /*
  FNXC:WorkspaceMemberIdentity 2026-11-12-04:40 (RUFU-379, code-review P0):
  The other half of the gitlink question, and the one the first cut of this card got wrong. The engine
  never advances a recorded gitlink (the merger refuses to stage a `160000` entry), so once a task
  commits inside a gitlink member, `gitlinkSha !== headSha` forever. Syncing on ANY disagreement
  therefore rewound the member's working tree to the base commit and detached its HEAD on every
  dispatch after the first commit — the executor watched its own commits vanish. Preflight red for this
  case: HEAD came back at the recorded gitlink and detached. Requirement 2's mandate to prefer syncing
  is satisfied by the behind case above; it never required rewinding a checkout that is ahead with the
  task's work in it.
  */
  it("never rewinds a member whose own commits put it ahead of the recorded gitlink", async () => {
    fixture = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const taskId = "FN-9507";
    const worktreeDir = fixture.createTaskWorktree(taskId);
    fixture.materializeMember(worktreeDir);
    const drifted = fixture.advanceMemberCheckout(worktreeDir);
    const branch = `fusion/${taskId.toLowerCase()}`;
    fixture.attachMemberBranch(worktreeDir, branch);
    const memberPath = fixture.memberWorktreePath(taskId);

    const task = {
      id: taskId,
      title: "member ahead of its gitlink",
      description: "workspace task",
      status: "in-progress",
      branch,
      worktree: worktreeDir,
      workspaceWorktrees: {
        [fixture.member]: {
          worktreePath: memberPath,
          branch,
          baseBranch: "main",
          baseCommitSha: fixture.recordedGitlinkSha(),
        },
      },
    } as unknown as Task;
    const { store, current, logs, auditRows } = makeAcquireFakeStore(task);

    const result = await acquireMember(taskId, store, current(), memberPath);

    expect(result).toMatchObject({ worktreePath: memberPath, alreadyAcquired: true });
    // The task's own work survived the dispatch: same sha, still attached to the task's branch.
    expect(fixture.memberHeadSha(worktreeDir)).toBe(drifted);
    expect(fixture.memberHeadBranch(worktreeDir)).toBe(branch);
    expect(readIfExists(join(memberPath, "DRIFT.md"))).toContain("the member moved on");
    // And it was reused, not repaired: no sync row, no block row, no false unusable sentence.
    expect(auditRows.filter((row) => row.mutationType === "worktree:workspace-member-gitlink-synced")).toHaveLength(0);
    expect(auditRows.filter((row) => row.mutationType === "worktree:workspace-member-blocked")).toHaveLength(0);
    expect(logs.some((line) => line.includes("is no longer usable"))).toBe(false);
  });

  it("does not loop: a second dispatch leaves an ahead member exactly where it was", async () => {
    fixture = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const taskId = "FN-9501";
    const worktreeDir = fixture.createTaskWorktree(taskId);
    fixture.materializeMember(worktreeDir);
    const drifted = fixture.advanceMemberCheckout(worktreeDir);
    const branch = `fusion/${taskId.toLowerCase()}`;
    fixture.attachMemberBranch(worktreeDir, branch);
    const memberPath = fixture.memberWorktreePath(taskId);

    const task = {
      id: taskId,
      title: "gitlink drift loop",
      description: "workspace task",
      status: "in-progress",
      branch,
      worktree: worktreeDir,
      workspaceWorktrees: {
        [fixture.member]: {
          worktreePath: memberPath,
          branch,
          baseBranch: "main",
          baseCommitSha: fixture.recordedGitlinkSha(),
        },
      },
    } as unknown as Task;
    const { store, current, logs, auditRows } = makeAcquireFakeStore(task);
    const registrationsBefore = fixture.worktreeCount(fixture.rootDir);

    const first = await acquireMember(taskId, store, current(), memberPath);
    const second = await acquireMember(taskId, store, current(), memberPath);

    expect(first.alreadyAcquired).toBe(true);
    expect(second.alreadyAcquired).toBe(true);
    expect(second.worktreePath).toBe(memberPath);
    expect(logs.filter((line) => line.includes("is no longer usable"))).toHaveLength(0);
    // Twelve dispatches produced twelve refusals in production; here two dispatches move nothing and
    // report nothing: same HEAD, same branch attachment, no growth in any store or audit row.
    expect(fixture.memberHeadSha(worktreeDir)).toBe(drifted);
    expect(fixture.memberHeadBranch(worktreeDir)).toBe(branch);
    expect(fixture.worktreeCount(fixture.rootDir)).toBe(registrationsBefore);
    expect(auditRows).toHaveLength(0);
  });

  it("still reports a genuinely missing member with the original sentence", async () => {
    fixture = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const taskId = "FN-9502";
    const worktreeDir = fixture.createTaskWorktree(taskId);
    const memberPath = fixture.memberWorktreePath(taskId);
    // Nothing is there at all: this really is the missing case the sentence was written for.
    rmSync(memberPath, { recursive: true, force: true });
    expect(existsSync(memberPath)).toBe(false);

    const task = {
      id: taskId,
      title: "gitlink missing",
      description: "workspace task",
      status: "in-progress",
      branch: `fusion/${taskId.toLowerCase()}`,
      worktree: worktreeDir,
      workspaceWorktrees: {
        [fixture.member]: {
          worktreePath: memberPath,
          branch: `fusion/${taskId.toLowerCase()}`,
          baseBranch: "main",
          baseCommitSha: fixture.recordedGitlinkSha(),
        },
      },
    } as unknown as Task;
    const { store, current, logs } = makeAcquireFakeStore(task);

    await acquireMember(taskId, store, current(), memberPath).catch(() => undefined);

    expect(logs.some((line) => line.includes("is no longer usable"))).toBe(true);
  });

  it("parks an uninitialized gitlink member as one named terminal state instead of looping", async () => {
    fixture = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const taskId = "FN-9504";
    const worktreeDir = fixture.createTaskWorktree(taskId);
    fixture.materializeMember(worktreeDir);
    // Present but empty: a gitlink with no checkout. Not missing, not unusable, and no re-acquire can fix it.
    fixture.dematerializeMember(worktreeDir);
    const memberPath = fixture.memberWorktreePath(taskId);

    const task = {
      id: taskId,
      title: "uninitialized gitlink",
      description: "workspace task",
      status: "in-progress",
      column: "in-progress",
      currentStep: 1,
      branch: `fusion/${taskId.toLowerCase()}`,
      worktree: worktreeDir,
      workspaceWorktrees: {
        [fixture.member]: {
          worktreePath: memberPath,
          branch: `fusion/${taskId.toLowerCase()}`,
          baseBranch: "main",
          baseCommitSha: fixture.recordedGitlinkSha(),
        },
      },
    } as unknown as Task;
    const { store, current, logs, auditRows } = makeAcquireFakeStore(task);

    const failure = await acquireMember(taskId, store, current(), memberPath).then(() => null, (e: unknown) => e);

    expect(failure).toBeInstanceOf(WorkspaceMemberBlockedError);
    expect((failure as WorkspaceMemberBlockedError).blockCode).toBe("workspace-member-uninitialized");
    // The bounded freeze: paused with the resume point retained, not an error the dispatcher re-buys.
    const parked = current();
    expect(parked.paused).toBe(true);
    expect(parked.externalBlock?.code).toBe("workspace-member-uninitialized");
    expect(parked.externalBlock?.resume.column).toBe("in-progress");
    expect(parked.externalBlock?.resume.worktree).toBe(worktreeDir);
    // One audited row, from the closed vocabulary, carrying no filesystem path anywhere.
    const blocked = auditRows.filter((row) => row.mutationType === "worktree:workspace-member-blocked");
    expect(blocked).toHaveLength(1);
    /*
    FNXC:WorkspaceMemberIdentity 2026-11-12-04:28 (RUFU-379, code-review P1):
    The terminal row names BOTH shas: the gitlink the superproject records, and the HEAD it could not
    find. Which of the two is wrong IS the operator's question here, and a dispatch that never reached the
    executor leaves this row as its only trace.
    */
    expect(Object.keys(blocked[0]!.metadata).sort()).toEqual(
      ["column", "code", "gitlinkSha", "headSha", "ownership", "presence", "repoRelPath", "resumeNodeId", "taskId"].sort(),
    );
    expect(blocked[0]!.metadata.ownership).toBe("root-administration");
    expect(blocked[0]!.metadata.presence).toBe("uninitialized");
    expect(blocked[0]!.metadata.gitlinkSha).toBe(fixture.recordedGitlinkSha());
    expect(blocked[0]!.metadata.headSha).toBeNull();
    // And it is never dressed up as the missing case.
    expect(logs.some((line) => line.includes("is no longer usable"))).toBe(false);

    /*
    FNXC:WorkspaceMemberIdentity 2026-11-12-04:28 (RUFU-379, code-review P1):
    The bound, measured on consecutive dispatches rather than described. The condition has not changed
    between the two dispatches, so the second one writes no block, adds no History line, and adds no
    audit row: the card still says it is blocked exactly once. This is the same repetition the card was
    filed against, in its milder post-fix form, and it is why the episode identity is (member, code,
    shas) with no counter in it.
    */
    const logsAfterFirst = logs.length;
    const writesBeforeSecond = current();
    const second = await acquireMember(taskId, store, writesBeforeSecond, memberPath).then(() => null, (e: unknown) => e);
    expect(second).toBeInstanceOf(WorkspaceMemberBlockedError);
    expect(auditRows.filter((row) => row.mutationType === "worktree:workspace-member-blocked")).toHaveLength(1);
    expect(logs).toHaveLength(logsAfterFirst);
    expect(current().externalBlock?.code).toBe("workspace-member-uninitialized");
  });

  it("parks a member it cannot name without deleting anything the operator might still need", async () => {
    fixture = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const taskId = "FN-9505";
    const worktreeDir = fixture.createTaskWorktree(taskId);
    const memberPath = fixture.memberWorktreePath(taskId);
    // A member directory carrying content but no checkout: Fusion cannot decide what the content is for,
    // so the park must freeze the card and leave the bytes exactly where they are.
    mkdirSync(memberPath, { recursive: true });
    writeFileSync(join(memberPath, "keep-me.txt"), "content nobody owns\n", "utf-8");

    const task = {
      id: taskId,
      title: "unowned member",
      description: "workspace task",
      status: "in-progress",
      column: "in-progress",
      currentStep: 0,
      branch: `fusion/${taskId.toLowerCase()}`,
      worktree: worktreeDir,
      workspaceWorktrees: {
        [fixture.member]: {
          worktreePath: memberPath,
          branch: `fusion/${taskId.toLowerCase()}`,
          baseBranch: "main",
        },
      },
    } as unknown as Task;
    const { store, current, logs, auditRows } = makeAcquireFakeStore(task);

    const failure = await acquireMember(taskId, store, current(), memberPath).then(() => null, (e: unknown) => e);

    expect(failure).toBeInstanceOf(WorkspaceMemberBlockedError);
    // The member IS a recorded gitlink, so the honest name is the uninitialized one, not "indeterminate"
    // and not "missing": the code comes from the resolution, never from the shape of the complaint.
    expect((failure as WorkspaceMemberBlockedError).blockCode).toBe("workspace-member-uninitialized");
    expect(current().externalBlock?.code).toBe("workspace-member-uninitialized");
    expect(auditRows.filter((row) => row.mutationType === "worktree:workspace-member-blocked")).toHaveLength(1);
    expect(logs.some((line) => line.includes("is no longer usable"))).toBe(false);
    // Nothing was deleted on the way to the park.
    expect(readFileSync(join(memberPath, "keep-me.txt"), "utf-8")).toContain("content nobody owns");
  });

  it("audits the sync that replaced the loop, so the fix's success is countable too", async () => {
    fixture = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const taskId = "FN-9506";
    const worktreeDir = fixture.createTaskWorktree(taskId);
    fixture.materializeMember(worktreeDir);
    const moved = fixture.advanceRecordedGitlinkForward(worktreeDir);
    const memberPath = fixture.memberWorktreePath(taskId);

    const task = {
      id: taskId,
      title: "synced drift",
      description: "workspace task",
      status: "in-progress",
      column: "in-progress",
      currentStep: 0,
      branch: `fusion/${taskId.toLowerCase()}`,
      worktree: worktreeDir,
      workspaceWorktrees: {
        [fixture.member]: {
          worktreePath: memberPath,
          branch: `fusion/${taskId.toLowerCase()}`,
          baseBranch: "main",
          baseCommitSha: moved.from,
        },
      },
    } as unknown as Task;
    const { store, current, auditRows } = makeAcquireFakeStore(task);

    await acquireMember(taskId, store, current(), memberPath);

    const synced = auditRows.filter((row) => row.mutationType === "worktree:workspace-member-gitlink-synced");
    expect(synced).toHaveLength(1);
    expect(synced[0]!.metadata.from).toBe(moved.from);
    expect(synced[0]!.metadata.to).toBe(moved.to);
    expect(Object.keys(synced[0]!.metadata).sort()).toEqual(["from", "repoRelPath", "taskId", "to"]);
  });

  it("keeps RUFU-390's phantom-member reuse arm byte-identical", async () => {
    fixture = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const taskId = "FN-9503";
    fixture.createTaskWorktree(taskId);
    // A phantom member: a plain directory in the root repository, with no gitlink recorded for it.
    const member = "phantom-member";
    mkdirSync(join(fixture.rootDir, member), { recursive: true });
    writeFileSync(join(fixture.rootDir, member, "loose.txt"), "loose\n", "utf-8");
    expect(treeEntryMode(fixture.rootDir, member)).toBe("");

    const task = {
      id: taskId,
      title: "phantom member",
      description: "workspace task",
      status: "in-progress",
      branch: `fusion/${taskId.toLowerCase()}`,
      worktree: fixture.taskWorktreeDir(taskId),
      workspaceWorktrees: {
        [member]: {
          worktreePath: fixture.taskWorktreeDir(taskId),
          branch: `fusion/${taskId.toLowerCase()}`,
          baseBranch: "main",
        },
      },
    } as unknown as Task;
    const { store, current, logs } = makeAcquireFakeStore(task);

    const result = await acquireWorkspaceRepoWorktree({
      repoRelPath: member,
      workspaceRootDir: fixture.rootDir,
      task: current(),
      store,
      settings: ACQUIRE_SETTINGS,
      registry: new ActiveSessionRegistry(),
      worktreePath: fixture.taskWorktreeDir(taskId),
    });

    // RUFU-390's answer is unchanged: the member is served from the worktree that already holds the
    // branch, and a phantom directory is never reported as a missing sub-repository checkout.
    expect(result).toMatchObject({ worktreePath: fixture.taskWorktreeDir(taskId), alreadyAcquired: true });
    expect(logs.some((line) => line.includes("is no longer usable"))).toBe(false);
  });
});
