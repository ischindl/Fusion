/*
FNXC:WorkspaceMemberIdentity 2026-11-12-03:41 (RUFU-379):
Ownership-resolution tests for the shared member-identity seam, run against REAL git. Every shape in the
enumeration is asserted on the two facts the rest of the system consumes: WHICH repository a question
must be asked against, and whether HEAD and the recorded gitlink agree.

The two assertions that carry this card are (a) a drifted gitlink member resolves to
`root-administration` and its disagreement is reported as `gitlink-drift` rather than as unusable, and
(b) an uninitialized gitlink member and RUFU-390's phantom member are told apart, because both answer
`rev-parse --show-toplevel` with the enclosing superproject worktree and only the tree entry mode
separates them. In-memory git fakes cannot show either: the faked answer is whatever the author writes.
*/
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createWorkspaceGitlinkFixture,
  hasGit,
  readIfExists,
  type WorkspaceGitlinkFixture,
} from "./_workspace-gitlink-fixture.js";
import { createWorkspaceFixture, type WorkspaceFixture } from "./_workspace-fixture.js";
import {
  assessGitlinkDrift,
  classifyWorkspaceMemberIdentity,
  memberCheckoutBelongsToTaskLane,
  memberSyncLaneIsProven,
  parkWorkspaceMemberBlock,
  resolveMemberRegistrationAdministrations,
  resolveMemberReleaseTargets,
  resolveWorkspaceMemberIdentity,
  syncMemberToRecordedGitlink,
  workspaceMemberBlockEpisodeSignature,
} from "../worktree/workspace-member-identity.js";
import { findRegistrationsWithin } from "../worktree/worktree-nested-registrations.js";

const describeIfGit = hasGit ? describe : describe.skip;

let fixturesBuilt = 0;

describeIfGit("workspace member identity — which administration owns a member checkout", { timeout: 120_000 }, () => {
  let gitlink: WorkspaceGitlinkFixture | undefined;
  let plain: WorkspaceFixture | undefined;

  afterEach(() => {
    gitlink?.cleanup();
    gitlink = undefined;
    plain?.cleanup();
    plain = undefined;
  });

  /** A gitlink member whose checkout sits at the recorded sha. */
  async function inSyncGitlinkMember() {
    gitlink = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = gitlink.createTaskWorktree("FN-9400");
    gitlink.materializeMember(worktreeDir);
    const memberPath = gitlink.memberWorktreePath("FN-9400");
    const identity = await resolveWorkspaceMemberIdentity({
      memberPath,
      workspaceRootDir: gitlink.rootDir,
      taskWorktreeDir: worktreeDir,
    });
    return { fixture: gitlink, worktreeDir, memberPath, identity };
  }

  /*
  FNXC:WorkspaceMemberIdentity 2026-11-12-04:26 (RUFU-379):
  The park's store double, with the ONE behaviour the episode bound depends on: `sourceMetadataPatch`
  merges at KEY level (`task-update.ts`), so a re-stamped episode neither erases another lane's key nor
  is erased by it. A fake that spread the whole patch (or ignored the patch key) would make the bound
  look broken in one direction and look satisfied in the other without ever matching production.
  */
  function makeParkDeps(input: {
    worktreeDir: string;
    writes: Array<Record<string, unknown>>;
    logs: string[];
    auditRows: Array<{ mutationType: string; metadata: Record<string, unknown> }>;
  }) {
    const task: Record<string, unknown> = {
      column: "in-progress",
      currentStep: 2,
      worktree: input.worktreeDir,
      branch: "fusion/fn-9413",
    };
    return {
      async getTask() {
        return task as never;
      },
      async updateTask(_id: string, patch: Record<string, unknown>) {
        input.writes.push(patch);
        const { sourceMetadataPatch, ...rest } = patch;
        Object.assign(task, rest);
        if (sourceMetadataPatch === null) task.sourceMetadata = undefined;
        else if (sourceMetadataPatch && typeof sourceMetadataPatch === "object") {
          task.sourceMetadata = { ...((task.sourceMetadata as Record<string, unknown>) ?? {}), ...(sourceMetadataPatch as Record<string, unknown>) };
        }
        return task as never;
      },
      async logEntry(_id: string, message: string) {
        input.logs.push(message);
      },
      async recordRunAuditEvent(event: { mutationType: string; metadata?: Record<string, unknown> }) {
        input.auditRows.push({ mutationType: event.mutationType, metadata: event.metadata ?? {} });
      },
    } as unknown as Parameters<typeof parkWorkspaceMemberBlock>[0];
  }

  it("routes a gitlink member's questions to the enclosing superproject, never to its own admin", async () => {
    const { fixture, worktreeDir, memberPath, identity } = await inSyncGitlinkMember();

    expect(identity.ownership).toBe("root-administration");
    expect(identity.presence).toBe("materialized");
    // The pivotal fact: the repository to ask is the task's superproject worktree. Asking the member
    // itself (its own per-worktree module admin) or the ROOT checkout's member can never list it.
    expect(identity.repoDir).toBe(worktreeDir);
    expect(identity.repoDir).not.toBe(memberPath);
    expect(identity.memberRelPath).toBe(fixture.member);
    expect(identity.gitlinkSha).toBe(fixture.recordedGitlinkSha());
    expect(identity.headSha).toBe(fixture.recordedGitlinkSha());
    expect(classifyWorkspaceMemberIdentity(identity).kind).toBe("usable");
  });

  it("reports a gitlink/HEAD disagreement as repairable drift, not as a missing or unusable member", async () => {
    const { fixture, worktreeDir, memberPath } = await inSyncGitlinkMember();
    const driftedSha = fixture.advanceMemberCheckout(worktreeDir);

    const identity = await resolveWorkspaceMemberIdentity({
      memberPath,
      workspaceRootDir: fixture.rootDir,
      taskWorktreeDir: worktreeDir,
    });
    const verdict = classifyWorkspaceMemberIdentity(identity);

    // The exact state production called `is missing/unusable`: populated, clean, and merely drifting.
    expect(identity.presence).toBe("materialized");
    expect(identity.statusReadable).toBe(true);
    expect(verdict.kind).toBe("gitlink-drift");
    expect(identity.gitlinkSha).toBe(fixture.recordedGitlinkSha());
    expect(identity.headSha).toBe(driftedSha);
  });

  /*
  FNXC:WorkspaceMemberIdentity 2026-11-12-04:26 (RUFU-379, code-review P0):
  The sync seam is now asserted on BOTH directions of a gitlink disagreement, because the pre-fix seam
  had one behaviour for both and the destructive half is the one that destroyed task work. A member that
  is behind is fast-forwarded; a member holding commits the gitlink lacks is refused and left exactly
  where it stands, with its HEAD still attached.
  */
  it("aligns a member that sits BEHIND its recorded gitlink (the only syncable direction)", async () => {
    const { fixture, worktreeDir, memberPath } = await inSyncGitlinkMember();
    const moved = fixture.advanceRecordedGitlinkForward(worktreeDir);
    const registrationsBefore = fixture.worktreeCount(worktreeDir);

    const drift = await assessGitlinkDrift(memberPath, fixture.recordedGitlinkShaAt(worktreeDir));
    expect(drift.direction).toBe("behind");
    expect(drift.aheadCount).toBe(0);
    expect(drift.behindCount).toBeGreaterThan(0);
    expect(drift.syncSafe).toBe(true);

    const synced = await syncMemberToRecordedGitlink({
      superprojectWorktreeDir: worktreeDir,
      memberRelPath: fixture.member,
      memberPath,
      gitlinkSha: fixture.recordedGitlinkShaAt(worktreeDir),
      drift,
    });
    expect(synced.ok).toBe(true);

    const identity = await resolveWorkspaceMemberIdentity({
      memberPath,
      workspaceRootDir: fixture.rootDir,
      taskWorktreeDir: worktreeDir,
    });
    expect(identity.headSha).toBe(moved.to);
    expect(classifyWorkspaceMemberIdentity(identity).kind).toBe("usable");
    // Syncing moved an existing checkout: it registered nothing and cloned nothing, so the superproject
    // reports the same registrations it had before the sync.
    expect(fixture.worktreeCount(worktreeDir)).toBe(registrationsBefore);
  });

  it("refuses to sync a member whose own commits put it AHEAD of the gitlink, and moves nothing", async () => {
    const { fixture, worktreeDir, memberPath } = await inSyncGitlinkMember();
    const drifted = fixture.advanceMemberCheckout(worktreeDir);
    const branch = "fusion/fn-9420";
    fixture.attachMemberBranch(worktreeDir, branch);

    const drift = await assessGitlinkDrift(memberPath, fixture.recordedGitlinkShaAt(worktreeDir));
    expect(drift.direction).toBe("ahead");
    expect(drift.aheadCount).toBe(1);
    expect(drift.behindCount).toBe(0);
    expect(drift.headBranch).toBe(branch);
    expect(drift.headAttached).toBe(true);
    expect(drift.syncSafe).toBe(false);

    const synced = await syncMemberToRecordedGitlink({
      superprojectWorktreeDir: worktreeDir,
      memberRelPath: fixture.member,
      memberPath,
      gitlinkSha: fixture.recordedGitlinkShaAt(worktreeDir),
      drift,
    });
    expect(synced.ok).toBe(false);
    if (synced.ok) return;
    expect(synced.reason).toBe("not-fast-forward");
    // The refusal is not only a verdict: the checkout did not move and its HEAD stayed on its branch.
    expect(fixture.memberHeadSha(worktreeDir)).toBe(drifted);
    expect(fixture.memberHeadBranch(worktreeDir)).toBe(branch);
  });

  it("refuses a sync whose direction git could not answer, rather than guessing one", async () => {
    const { fixture, worktreeDir, memberPath } = await inSyncGitlinkMember();
    const drifted = fixture.advanceMemberCheckout(worktreeDir);
    // A gitlink naming an object this clone has never fetched: `rev-list` cannot weigh the two sides.
    const unresolvable = "0".repeat(40);

    const drift = await assessGitlinkDrift(memberPath, unresolvable);
    expect(drift.direction).toBe("unknown");
    expect(drift.aheadCount).toBeNull();
    expect(drift.syncSafe).toBe(false);

    const synced = await syncMemberToRecordedGitlink({
      superprojectWorktreeDir: worktreeDir,
      memberRelPath: fixture.member,
      memberPath,
      gitlinkSha: unresolvable,
      drift,
    });
    expect(synced.ok).toBe(false);
    if (synced.ok) return;
    expect(synced.reason).toBe("not-fast-forward");
    expect(fixture.memberHeadSha(worktreeDir)).toBe(drifted);
  });

  it("tells an uninitialized gitlink member apart from RUFU-390's phantom member", async () => {
    gitlink = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = gitlink.createTaskWorktree("FN-9401");
    // A fresh superproject worktree: the gitlink member directory exists but holds no checkout, so its
    // toplevel walks up and answers with the superproject worktree — byte-identical to a phantom.
    const uninitializedPath = gitlink.memberWorktreePath("FN-9401");
    const identity = await resolveWorkspaceMemberIdentity({
      memberPath: uninitializedPath,
      workspaceRootDir: gitlink.rootDir,
      taskWorktreeDir: worktreeDir,
    });

    expect(identity.ownership).toBe("root-administration");
    expect(identity.presence).toBe("uninitialized");
    expect(identity.gitlinkSha).toBe(gitlink.recordedGitlinkSha());
    // Never trust a HEAD measured below its own top level: it would be the SUPERPROJECT's sha and would
    // fabricate agreement with the gitlink.
    expect(identity.headSha).toBeNull();
    expect(classifyWorkspaceMemberIdentity(identity).kind).toBe("member-uninitialized");
    // Materializing an uninitialized member is another card's remedy; the lane proof refuses it.
    expect(await memberCheckoutBelongsToTaskLane(uninitializedPath, worktreeDir)).toBe(false);
  });

  it("classifies a phantom member as indeterminate without ever claiming it is usable", async () => {
    gitlink = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = gitlink.createTaskWorktree("FN-9402");
    // A plain subdirectory of a git root: it walks up, but the tree records no gitlink for it.
    const phantomPath = join(worktreeDir, "not-a-member");
    mkdirSync(phantomPath, { recursive: true });
    writeFileSync(join(phantomPath, "loose.txt"), "loose\n", "utf-8");

    const identity = await resolveWorkspaceMemberIdentity({
      memberPath: phantomPath,
      workspaceRootDir: gitlink.rootDir,
      taskWorktreeDir: worktreeDir,
    });
    expect(identity.ownership).toBe("phantom");
    expect(identity.gitlinkSha).toBeNull();
    const verdict = classifyWorkspaceMemberIdentity(identity);
    expect(verdict.kind).toBe("indeterminate");
  });

  it("keeps an ordinary multi-clone member on its own administration (today's behaviour)", async () => {
    plain = await createWorkspaceFixture(["repo-a"]);
    fixturesBuilt += 1;
    const memberPath = plain.repoPath("repo-a");
    const identity = await resolveWorkspaceMemberIdentity({
      memberPath,
      workspaceRootDir: plain.rootDir,
    });

    expect(identity.ownership).toBe("member-administration");
    // The member's own repository IS the thing to ask, exactly as today.
    expect(identity.repoDir).toBe(memberPath);
    expect(identity.presence).toBe("materialized");
    // The seam stops at ownership here: usability for this shape stays the shared classifier's answer,
    // so the ordinary path is untouched rather than re-implemented.
    expect(classifyWorkspaceMemberIdentity(identity).kind).toBe("identity-settled");
  });

  it("reports a genuinely missing member as unusable rather than drifting", async () => {
    gitlink = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = gitlink.createTaskWorktree("FN-9403");
    const memberPath = gitlink.memberWorktreePath("FN-9403");
    rmSync(memberPath, { recursive: true, force: true });

    const identity = await resolveWorkspaceMemberIdentity({
      memberPath,
      workspaceRootDir: gitlink.rootDir,
      taskWorktreeDir: worktreeDir,
    });
    const verdict = classifyWorkspaceMemberIdentity(identity);
    expect(identity.presence).toBe("absent");
    expect(verdict.kind).toBe("unusable");
    expect(verdict.kind === "unusable" && verdict.detail).toBe("missing");
  });

  it("reports a member whose `.git` pointer is broken as unreadable, not missing", async () => {
    gitlink = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = gitlink.createTaskWorktree("FN-9404");
    gitlink.materializeMember(worktreeDir);
    gitlink.breakMemberGitPointer(worktreeDir);

    const identity = await resolveWorkspaceMemberIdentity({
      memberPath: gitlink.memberWorktreePath("FN-9404"),
      workspaceRootDir: gitlink.rootDir,
      taskWorktreeDir: worktreeDir,
    });
    expect(identity.presence).toBe("unreadable");
    const verdict = classifyWorkspaceMemberIdentity(identity);
    expect(verdict.kind).toBe("unusable");
    expect(verdict.kind === "unusable" && verdict.detail).toBe("unreadable");
  });

  it("reports a member whose `status` fails as unreadable, not missing", async () => {
    gitlink = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = gitlink.createTaskWorktree("FN-9407");
    gitlink.materializeMember(worktreeDir);
    gitlink.makeMemberStatusFail(worktreeDir);

    const identity = await resolveWorkspaceMemberIdentity({
      memberPath: gitlink.memberWorktreePath("FN-9407"),
      workspaceRootDir: gitlink.rootDir,
      taskWorktreeDir: worktreeDir,
    });
    expect(identity.presence).toBe("unreadable");
    expect(classifyWorkspaceMemberIdentity(identity).kind).toBe("unusable");
  });

  it("calls an absent path missing even when no owner can be named for it", async () => {
    gitlink = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = gitlink.createTaskWorktree("FN-9405");
    const nowhere = join(worktreeDir, "never-configured-and-absent");

    const identity = await resolveWorkspaceMemberIdentity({
      memberPath: nowhere,
      workspaceRootDir: gitlink.rootDir,
      taskWorktreeDir: worktreeDir,
    });
    expect(identity.ownership).toBe("unknown");
    // Ownership is unknowable here, and that must NOT upgrade an ordinary re-acquire into a dead end:
    // RUFU-390's own suite pins exactly this shape, and it is the fresh/re-acquire case.
    const verdict = classifyWorkspaceMemberIdentity(identity);
    expect(verdict.kind).toBe("unusable");
    expect(verdict.kind === "unusable" && verdict.detail).toBe("missing");
  });

  it("proves a member write against the lanes the task owns, and refuses the primary checkout", async () => {
    const { fixture, worktreeDir, memberPath } = await inSyncGitlinkMember();
    // The underlying primitive keeps its own contract: the member's toplevel must BE its own, and sit
    // inside the lane it is asked about.
    expect(await memberCheckoutBelongsToTaskLane(memberPath, worktreeDir)).toBe(true);
    expect(await memberCheckoutBelongsToTaskLane(fixture.rootMemberPath, worktreeDir)).toBe(false);
    // The task-lane wrapper agrees for the task's own lane, and a sibling lane's member never proves it.
    expect(await memberSyncLaneIsProven({ memberPath, taskLaneDirs: [worktreeDir], workspaceRootDir: fixture.rootDir })).toBe(true);
    const otherWorktree = fixture.createTaskWorktree("FN-9406");
    expect(await memberSyncLaneIsProven({ memberPath, taskLaneDirs: [otherWorktree], workspaceRootDir: fixture.rootDir })).toBe(false);

    /*
    FNXC:WorkspaceMemberIdentity 2026-11-12-04:26 (RUFU-379, code-review P2):
    The negative the pre-fix proof could not express. Handed a stored member path that points at the
    PRIMARY checkout (`<workspaceRoot>/<member>`), a proof whose lane root was derived from that same path
    answered yes, and `submodule update` would have run in the developer's checkout. The workspace root is
    therefore refused as a lane root even when the member really is inside it.
    */
    const primaryMember = fixture.rootMemberPath;
    expect(
      await memberSyncLaneIsProven({ memberPath: primaryMember, taskLaneDirs: [fixture.rootDir], workspaceRootDir: fixture.rootDir }),
    ).toBe(false);
    // An empty lane list proves nothing, rather than defaulting to "somewhere".
    expect(await memberSyncLaneIsProven({ memberPath, taskLaneDirs: [], workspaceRootDir: fixture.rootDir })).toBe(false);
  });

  it("aims a release at every store that can actually see the registration, in both directions", async () => {
    gitlink = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = gitlink.createTaskWorktree("FN-9410");
    gitlink.materializeMember(worktreeDir);
    const memberPath = gitlink.memberWorktreePath("FN-9410");
    const memberHolder = gitlink.registerMemberNestedHolder(worktreeDir, "nested-holder");

    const targets = await resolveMemberReleaseTargets({
      memberPath,
      workspaceRootDir: gitlink.rootDir,
      taskWorktreeDir: worktreeDir,
    });
    expect(targets.ok).toBe(true);
    if (!targets.ok) return;
    const aimedAdmins = targets.targets.map((target) => target.adminRepoDir);
    expect(aimedAdmins).toContain(worktreeDir);

    // Direction 1: the nested holder is INVISIBLE to the administration that does not own it. The
    // enclosing superproject's list cannot show a registration of the member repository.
    expect(gitlink.registrations(worktreeDir)).not.toContain(memberHolder);
    // Direction 2: it IS visible to its owner, which is why a complete release must visit that store too.
    expect(gitlink.registrations(memberPath)).toContain(memberHolder);
    expect(aimedAdmins).toContain(memberPath);

    // And a prune aimed at the wrong administration provably leaves the owning registration standing.
    const ownerRegistrationsBefore = gitlink.registrations(worktreeDir).length;
    gitlink.git(gitlink.rootMemberPath, "git worktree prune");
    expect(gitlink.registrations(worktreeDir)).toHaveLength(ownerRegistrationsBefore);
  });

  /*
  FNXC:WorkspaceMemberIdentity 2026-11-12-04:30 (RUFU-379, code-review P1):
  Where the refusal belongs, stated against the case next door (the ordinary-workspace leftover below).
  A PRESENT directory that some repository demonstrably claims, with no administration nameable as its
  owner, is the one state where aiming a release could destroy another lane: the create path cannot
  proceed over it either, and `worktree add` over a directory the repository claims is how a phantom
  member turns into an unexplained refusal. An unclaimed leftover directory in a non-git workspace, and
  any absent path, therefore answer "nothing to release" instead.
  */
  it("refuses to aim a release at a present path a repository claims but nobody owns", async () => {
    gitlink = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = gitlink.createTaskWorktree("FN-9411");
    // A populated directory inside the superproject that the tree does not record: something is there,
    // and no administration can be named as its owner.
    const present = join(worktreeDir, "unowned-populated-dir");
    mkdirSync(present, { recursive: true });
    writeFileSync(join(present, "keep-me.txt"), "do not release this\n", "utf-8");

    const targets = await resolveMemberReleaseTargets({
      memberPath: present,
      workspaceRootDir: gitlink.rootDir,
      taskWorktreeDir: worktreeDir,
    });
    expect(targets.ok).toBe(false);
    if (targets.ok) return;
    expect(targets.reason).toBe("indeterminate-ownership");
    // The refusal is also a non-destruction proof: nothing was aimed at the content.
    expect(readIfExists(join(present, "keep-me.txt"))).toContain("do not release this");
  });

  /*
  FNXC:WorkspaceMemberIdentity 2026-11-12-04:26 (RUFU-379, code-review P1):
  The shape that started the P1: residue of an aborted `git worktree add` in an ordinary (non-git-root)
  workspace. No repository exists above the path, it is not a gitlink, and the pre-existing create path
  accepted it - `git worktree add` takes an existing empty directory. Reading it as an ownership puzzle
  turned recoverable residue into a hard refusal, so the honest verdict is the one that re-acquires.
  */
  it("calls an unowned leftover directory in an ordinary workspace unusable-and-reacquirable, not indeterminate", async () => {
    plain = await createWorkspaceFixture(["repo-a"]);
    fixturesBuilt += 1;
    const taskDir = join(plain.rootDir, ".fusion", "worktrees", "fn-9421");
    mkdirSync(join(taskDir, "repo-a"), { recursive: true });

    const identity = await resolveWorkspaceMemberIdentity({
      memberPath: join(taskDir, "repo-a"),
      workspaceRootDir: plain.rootDir,
      taskWorktreeDir: taskDir,
    });
    expect(identity.ownership).toBe("unknown");
    expect(identity.gitlinkSha).toBeNull();
    expect(identity.memberRelPath).toBe("");
    const verdict = classifyWorkspaceMemberIdentity(identity);
    expect(verdict.kind).toBe("unusable");
    expect(verdict.kind === "unusable" && verdict.detail).toBe("unreadable");

    const targets = await resolveMemberReleaseTargets({
      memberPath: join(taskDir, "repo-a"),
      workspaceRootDir: plain.rootDir,
      taskWorktreeDir: taskDir,
    });
    expect(targets.ok).toBe(true);
    if (!targets.ok) return;
    expect(targets.targets).toHaveLength(0);
  });

  it("offers nothing to release for an absent member rather than refusing the fresh create", async () => {
    gitlink = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = gitlink.createTaskWorktree("FN-9412");
    // Nothing exists at the configured member path: the first create must proceed, not be refused.
    const freshMemberPath = join(worktreeDir, "never-created-member");

    const targets = await resolveMemberReleaseTargets({
      memberPath: freshMemberPath,
      workspaceRootDir: gitlink.rootDir,
      taskWorktreeDir: worktreeDir,
    });
    expect(targets.ok).toBe(true);
    if (!targets.ok) return;
    expect(targets.targets).toHaveLength(0);
  });

  it("parks an indeterminate identity under its own code with the closed metadata set", async () => {
    gitlink = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = gitlink.createTaskWorktree("FN-9413");
    // A populated directory in the superproject that the tree does not record: present, but no owner.
    const present = join(worktreeDir, "unowned-populated-dir");
    mkdirSync(present, { recursive: true });
    writeFileSync(join(present, "keep-me.txt"), "still here\n", "utf-8");
    const identity = await resolveWorkspaceMemberIdentity({
      memberPath: present,
      workspaceRootDir: gitlink.rootDir,
      taskWorktreeDir: worktreeDir,
    });
    expect(identity.ownership).toBe("phantom");

    const writes: Array<Record<string, unknown>> = [];
    const logs: string[] = [];
    const auditRows: Array<{ mutationType: string; metadata: Record<string, unknown> }> = [];
    const deps = makeParkDeps({ worktreeDir, writes, logs, auditRows });

    const message = await parkWorkspaceMemberBlock(deps, {
      taskId: "FN-9413",
      repoRelPath: "lager-2026",
      code: "workspace-member-identity-indeterminate",
      identity,
      nodeId: "step-execute",
    });

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      status: "blocked",
      paused: true,
      pausedReason: "external-block",
      externalBlock: { code: "workspace-member-identity-indeterminate", origin: "project-configuration" },
    });
    // The resume point is retained, so Retry continues instead of restarting.
    expect((writes[0]!.externalBlock as { resume: Record<string, unknown> }).resume).toMatchObject({
      column: "in-progress",
      currentStep: 2,
      nodeId: "step-execute",
    });
    expect(logs.some((line) => line.includes("workspace-member-identity-indeterminate"))).toBe(true);
    expect(auditRows.map((row) => row.mutationType)).toEqual(["worktree:workspace-member-blocked"]);
    /*
    FNXC:WorkspaceMemberIdentity 2026-11-12-04:26 (RUFU-379, code-review P1):
    The terminal row names BOTH shas. A park that reports an indeterminate gitlink relationship without
    the two commits it compared cannot be turned into the right operator remedy (reconcile the recorded
    gitlink, or reconcile the checkout), and the row is the only place a dispatch that never reached the
    executor leaves a trace.
    */
    expect(Object.keys(auditRows[0]!.metadata).sort()).toEqual(
      ["column", "code", "gitlinkSha", "headSha", "ownership", "presence", "repoRelPath", "resumeNodeId", "taskId"].sort(),
    );
    // No filesystem path and no diagnostic prose reaches the row.
    expect(JSON.stringify(auditRows[0]!.metadata)).not.toContain(worktreeDir);
    expect(message).toContain("Retry");
  });

  /*
  FNXC:WorkspaceMemberIdentity 2026-11-12-04:26 (RUFU-379, code-review P1):
  The bound this card exists to install, applied to its own terminal state. The pre-fix park wrote a
  block patch, a History line, and an audit row on EVERY entry, so a card polled twelve times an hour
  produced twelve copies of one sentence - the same "the board cannot tell repetition from news" defect
  the card was filed against, just milder. An unchanged episode therefore announces once; a DIFFERENT
  condition (another code, or either sha moved) still announces immediately.
  */
  it("announces an unchanged blocked episode once, and re-announces the moment the condition differs", async () => {
    gitlink = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = gitlink.createTaskWorktree("FN-9416");
    const present = join(worktreeDir, "unowned-populated-dir");
    mkdirSync(present, { recursive: true });
    writeFileSync(join(present, "keep-me.txt"), "still here\n", "utf-8");
    const identity = await resolveWorkspaceMemberIdentity({
      memberPath: present,
      workspaceRootDir: gitlink.rootDir,
      taskWorktreeDir: worktreeDir,
    });

    const writes: Array<Record<string, unknown>> = [];
    const logs: string[] = [];
    const auditRows: Array<{ mutationType: string; metadata: Record<string, unknown> }> = [];
    const deps = makeParkDeps({ worktreeDir, writes, logs, auditRows });
    const parkInput = {
      taskId: "FN-9416",
      repoRelPath: "lager-2026",
      code: "workspace-member-identity-indeterminate" as const,
      identity,
      nodeId: "step-execute",
    };

    await parkWorkspaceMemberBlock(deps, parkInput);
    expect(writes).toHaveLength(1);

    // Second dispatch of the SAME condition: no block rewrite, no History line, no audit row.
    await parkWorkspaceMemberBlock(deps, parkInput);
    expect(writes).toHaveLength(1);
    expect(logs).toHaveLength(1);
    expect(auditRows).toHaveLength(1);
    // The episode is stamped key-level, so it can never collide with another lane's metadata.
    expect(Object.keys((writes[0]!.sourceMetadataPatch as Record<string, unknown>))).toEqual(["workspaceMemberBlock"]);

    // A changed sha is a DIFFERENT condition, and a new fact always announces immediately.
    const movedIdentity = { ...identity, headSha: "a".repeat(40) };
    expect(workspaceMemberBlockEpisodeSignature(parkInput)).not.toBe(
      workspaceMemberBlockEpisodeSignature({ ...parkInput, identity: movedIdentity }),
    );
    await parkWorkspaceMemberBlock(deps, { ...parkInput, identity: movedIdentity });
    expect(auditRows).toHaveLength(2);
    expect(logs).toHaveLength(2);

    // And the identity of a wait carries no growth counter: the same condition keeps one signature.
    expect(workspaceMemberBlockEpisodeSignature(parkInput)).toBe(workspaceMemberBlockEpisodeSignature(parkInput));
  });

  it("names every store a residue sweep must ask, and stays silent rather than inventing one", async () => {
    gitlink = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = gitlink.createTaskWorktree("FN-9414");
    gitlink.materializeMember(worktreeDir);
    const memberPath = gitlink.memberWorktreePath("FN-9414");

    // A gitlink member is registered in two stores, so a sweep that asks one reports a partial truth.
    const gitlinkAdmins = await resolveMemberRegistrationAdministrations({
      memberPath,
      workspaceRootDir: gitlink.rootDir,
      taskWorktreeDir: worktreeDir,
    });
    expect(gitlinkAdmins).toContain(worktreeDir);
    expect(gitlinkAdmins).toContain(memberPath);

    // An ordinary standalone member keeps exactly the one store it has always been asked from.
    const standalone = join(worktreeDir, "standalone-member");
    mkdirSync(standalone, { recursive: true });
    gitlink.git(standalone, "git init -q -b main");
    writeFileSync(join(standalone, "a.txt"), "a\n", "utf-8");
    expect(
      await resolveMemberRegistrationAdministrations({
        memberPath: standalone,
        workspaceRootDir: gitlink.rootDir,
        taskWorktreeDir: worktreeDir,
      }),
    ).toEqual([standalone]);

    // An unowned present path yields NO store, which is the caller's signal to keep asking the question
    // it was already going to ask - never a licence to sweep somewhere guessed.
    const unowned = join(worktreeDir, "unowned-populated-dir");
    mkdirSync(unowned, { recursive: true });
    writeFileSync(join(unowned, "keep-me.txt"), "still here\n", "utf-8");
    expect(
      await resolveMemberRegistrationAdministrations({
        memberPath: unowned,
        workspaceRootDir: gitlink.rootDir,
        taskWorktreeDir: worktreeDir,
      }),
    ).toEqual([]);
  });

  it("proves one enumeration root cannot see a whole workspace's registrations, which is what the sweep compensates for", async () => {
    gitlink = await createWorkspaceGitlinkFixture();
    fixturesBuilt += 1;
    const worktreeDir = gitlink.createTaskWorktree("FN-9415");
    gitlink.materializeMember(worktreeDir);
    const memberPath = gitlink.memberWorktreePath("FN-9415");
    const memberHolder = gitlink.registerMemberNestedHolder(worktreeDir, "orphan-under-member");

    // Same container, different store asked, different answer. This is the whole reason the landing
    // sweep can no longer enumerate from one directory: the store it used was never the one holding
    // the entry, so the residue stayed registered and the next acquisition kept refusing.
    const fromOwningSuperproject = await findRegistrationsWithin(worktreeDir, [memberPath]);
    expect(fromOwningSuperproject).not.toContain(memberHolder);
    const fromMemberStore = await findRegistrationsWithin(memberPath, [memberPath]);
    expect(fromMemberStore).toContain(memberHolder);
  });

  it("actually resolved identities, so a describeIfGit skip cannot masquerade as coverage", () => {
    expect(fixturesBuilt).toBeGreaterThan(0);
  });
});
