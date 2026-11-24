/*
FNXC:WorkspaceReviewEvidence 2026-11-24-00:26 (RUFU-466) — the symptom, end to end, on real git.

SANE-538 is a workspace card whose member checkout `lager-2026` vanished from disk while its
`workspaceWorktrees` entry survived. The member's recorded base is a commit of the MEMBER repository, so
probing it where the entry points reads the ENCLOSING root repository's object store — which also carries
the same `fusion/<id>` branch name, so the branch probe succeeds and only the base read dies:
`git rev-parse --verify 08646aed…^{commit}` -> `fatal: Needed a single revision`. RUFU-519 turned that into
a named condition and RUFU-466 gave the parked card its recovery owner. Neither half had real-git coverage
of the whole chain, which is why the ownership gap could sit closed for weeks: every existing test stopped
at one seam.

Everything asserted here is a product output, not a string this file invented: the parked `task.error` in
the end-to-end test is the message `landWorkspaceTask` actually threw a moment earlier, wrapped only by the
route-graph prefix that writes `task.error` in production. If the capture's wording, the wrapper's shape, or
the matcher's literal drift apart, this file goes red.

Topology is the saneca shape, not the plain fixture shape: the workspace root is itself a git repository
carrying the task branch, and each member worktree lives INSIDE the root's task worktree. A member worktree
is removed with `rm -rf` + `worktree prune`, leaving the empty leftover directory the card still points at.
*/
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Settings, Task } from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";
import { landWorkspaceTask } from "../merge/merger-ai.js";
import { captureWorkspaceReviewEvidence } from "../worktree/workspace-review-evidence.js";
import { isWorkspaceMemberCheckoutMissingFailure } from "../healing/restart-recovery-coordinator.js";
import { createStore } from "./_self-healing-store-fake.js";
import { hasGit } from "./_workspace-fixture.js";

const describeIfGit = hasGit ? describe : describe.skip;

const TASK_ID = "SANE-538";
const BRANCH = "fusion/sane-538";
const GONE = "lager-2026";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
}

/**
 * A commit unique to this fixture repo. Two `commit --allow-empty -m initial` calls in the same second
 * produce byte-identical trees and therefore the SAME sha, which would let a base meant to be unknown to
 * the root repository resolve there after all — testing nothing.
 */
function initRepo(dir: string, label: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Fusion Test");
  writeFileSync(join(dir, "README.md"), `# ${label}\n`);
  git(dir, "add", "README.md");
  git(dir, "commit", "-m", `initial ${label}`);
  return git(dir, "rev-parse", "HEAD");
}

interface Fixture {
  rootDir: string;
  /** The workspace root repository's own task worktree — the enclosing repository a vanished member resolves to. */
  rootTaskWorktree: string;
  /** Member source repositories, each with its own independent object store. */
  sources: Record<string, string>;
  /** Recorded base of each member (a real commit of THAT member, unknown to the root store). */
  bases: Record<string, string>;
  /** Create a live member worktree inside the root task worktree. */
  memberWorktree(name: string): string;
}

function buildFixture(): Fixture {
  const rootDir = mkdtempSync(join(tmpdir(), "fusion-member-missing-git-"));
  const fx: Fixture = {
    rootDir,
    rootTaskWorktree: "",
    sources: {},
    bases: {},
    memberWorktree: (name: string) => {
      const worktreePath = join(fx.rootTaskWorktree, name);
      git(fx.sources[name]!, "worktree", "add", worktreePath, "-b", BRANCH);
      git(worktreePath, "config", "user.email", "test@example.com");
      git(worktreePath, "config", "user.name", "Fusion Test");
      return worktreePath;
    },
  };

  const workspaceRoot = join(rootDir, "workspace");
  initRepo(workspaceRoot, "workspace-root");
  // The root repository carries the task branch too. That is the whole hazard: a branch probe at a
  // vanished member's path succeeds and only the base read can tell the two stores apart.
  fx.rootTaskWorktree = join(workspaceRoot, ".fusion", "worktrees", "sane-538");
  git(workspaceRoot, "worktree", "add", fx.rootTaskWorktree, "-b", BRANCH);
  expect(git(workspaceRoot, "branch", "--list", BRANCH)).toContain(BRANCH);

  for (const name of ["saneca", GONE, "lager-manager", "stranger"]) {
    fx.sources[name] = join(rootDir, "sources", name);
    fx.bases[name] = initRepo(fx.sources[name]!, name);
  }
  return fx;
}

/** The saneca failure shape: one healthy member with a real change, one member whose worktree is gone. */
function buildVanishedMember(fx: Fixture) {
  const healthy = fx.memberWorktree("saneca");
  writeFileSync(join(healthy, "shipped.ts"), "export const shipped = true;\n");
  git(healthy, "add", "shipped.ts");
  git(healthy, "commit", "-m", `feat(${TASK_ID}): ship in saneca`);

  const gone = fx.memberWorktree(GONE);
  writeFileSync(join(gone, "wip.ts"), "export const wip = true;\n");
  git(gone, "add", "wip.ts");
  git(gone, "commit", "-m", `feat(${TASK_ID}): work in ${GONE}`);
  // Removed out from under the card, the way production loses one: the directory tree goes, git forgets
  // the registration, and only the empty leftover at the recorded path survives.
  rmSync(gone, { recursive: true, force: true });
  git(fx.sources[GONE]!, "worktree", "prune");
  mkdirSync(gone, { recursive: true });
  return gone;
}

function entries(fx: Fixture, paths: Record<string, string>): NonNullable<Task["workspaceWorktrees"]> {
  return Object.fromEntries(Object.entries(paths).map(([name, worktreePath]) => [
    name,
    { worktreePath, branch: BRANCH, baseCommitSha: fx.bases[name]! },
  ])) as NonNullable<Task["workspaceWorktrees"]>;
}

function taskFor(workspaceWorktrees: NonNullable<Task["workspaceWorktrees"]>, overrides: Partial<Task> = {}): Task {
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  return {
    id: TASK_ID,
    title: "Workspace card whose member checkout vanished",
    description: "",
    column: "in-review",
    status: null,
    error: null,
    branch: BRANCH,
    worktree: null,
    paused: false,
    dependencies: [],
    attachments: [],
    log: [],
    steps: [{ id: "s1", status: "done" }, { id: "s2", status: "done" }],
    enabledWorkflowSteps: [],
    modifiedFiles: ["saneca/shipped.ts"],
    repositoryScope: {
      state: "confirmed",
      repositories: Object.keys(workspaceWorktrees),
      confirmedBy: "plan",
      revision: 1,
    },
    workspaceWorktrees,
    createdAt: old,
    updatedAt: old,
    columnMovedAt: old,
    ...overrides,
  } as Task;
}

describeIfGit("a vanished workspace member checkout (RUFU-466, real git)", () => {
  let fx: Fixture;
  afterEach(() => {
    rmSync(fx?.rootDir, { recursive: true, force: true });
  });

  it("premise: the member base is a real commit in the member store and no object in the enclosing root store", () => {
    /*
    Every refusal below rests on this. If the two stores shared history, the base would resolve in the root
    repository, the wrong-store probe would SUCCEED, and the tests would be measuring a fixture accident
    instead of the bug. Same-named branch, disjoint object stores — that asymmetry is the defect.
    */
    fx = buildFixture();
    expect(git(fx.sources[GONE]!, "cat-file", "-t", fx.bases[GONE]!)).toBe("commit");
    expect(() => git(fx.rootTaskWorktree, "cat-file", "-t", fx.bases[GONE]!)).toThrow();
    // And the root worktree does carry the branch the old code would have happily resolved.
    expect(git(fx.rootTaskWorktree, "rev-parse", "--verify", `${BRANCH}^{commit}`)).toBeTruthy();
  });

  it("refuses with the member, the path and the classification — the sentence the operator read", async () => {
    fx = buildFixture();
    const gone = buildVanishedMember(fx);

    await expect(captureWorkspaceReviewEvidence({
      task: taskFor(entries(fx, { saneca: join(fx.rootTaskWorktree, "saneca"), [GONE]: gone })),
      workspaceRootDir: join(fx.rootDir, "workspace"),
      settings: {},
    })).rejects.toMatchObject({
      name: "WorkspaceMemberEvidenceError",
      repository: GONE,
      reasonCode: "member-worktree-missing",
      classification: `workspace-member-worktree-missing:${GONE}`,
      message: expect.stringContaining(gone),
    });
  });

  it("composes the classification into the finalize refusal with no raw git stderr on the operator's path", async () => {
    /*
    The wrapper in `landWorkspaceTask` is the last place this cause can still be named before it becomes
    `task.error`. Before RUFU-519 the raw `fatal: Needed a single revision` rode out of here, naming no
    repository and no condition — and it is still what a pre-RUFU-519 card carries.
    */
    fx = buildFixture();
    const gone = buildVanishedMember(fx);
    const task = taskFor(entries(fx, { saneca: join(fx.rootTaskWorktree, "saneca"), [GONE]: gone }));
    const store = createStore([task], { autoMerge: false });

    const message = await landWorkspaceTask(store, task, join(fx.rootDir, "workspace"), {}, {
      mergeAgent: async () => undefined,
      reviewAgent: async () => "REVIEW_VERDICT: approve",
    }).then(() => "", (error: unknown) => String((error as Error).message));

    expect(message).toContain(`workspace-member-worktree-missing:${GONE}`);
    expect(message).toContain(`Workspace repository "${GONE}" has no worktree at ${gone}`);
    expect(message).not.toContain("Needed a single revision");
    expect(message).not.toContain("fatal:");
  });

  it("never lets a zero-contribution member act as a veto: two members that change nothing capture clean", async () => {
    /*
    SANE-538's other two members were innocent, and the card's own reading of them is what proves the
    refusal was about the vanished checkout and not about emptiness:
      • `lager-manager` sits exactly on its recorded base -> ahead:false, zero files.
      • `saneca-netzero` carries a commit and its revert      -> ahead:true, netZero:true, zero files.
    Neither is a refusal, neither is `modifiedRepositories`, and no file of theirs reaches `modifiedFiles`.
    */
    fx = buildFixture();
    const healthy = fx.memberWorktree("saneca");
    writeFileSync(join(healthy, "shipped.ts"), "export const shipped = true;\n");
    git(healthy, "add", "shipped.ts");
    git(healthy, "commit", "-m", `feat(${TASK_ID}): ship in saneca`);

    // Exactly on base: no commit at all on the task branch.
    fx.memberWorktree(GONE);

    // Ahead, but with nothing to show for it: a change and its revert.
    const netZero = fx.memberWorktree("lager-manager");
    writeFileSync(join(netZero, "wobble.ts"), "export const wobble = 1;\n");
    git(netZero, "add", "wobble.ts");
    git(netZero, "commit", "-m", `feat(${TASK_ID}): add wobble`);
    git(netZero, "revert", "--no-edit", "HEAD");

    const evidence = await captureWorkspaceReviewEvidence({
      task: taskFor(entries(fx, {
        saneca: healthy,
        [GONE]: join(fx.rootTaskWorktree, GONE),
        "lager-manager": netZero,
      })),
      workspaceRootDir: join(fx.rootDir, "workspace"),
      settings: {},
    });

    const byRepo = Object.fromEntries(evidence.repositories.map((repo) => [repo.repository, repo]));
    expect(evidence.repositories).toHaveLength(3);
    expect(byRepo["saneca"]!.files).toEqual(["shipped.ts"]);
    expect(byRepo[GONE]!).toMatchObject({ files: [], ahead: false, netZero: false });
    expect(byRepo["lager-manager"]!).toMatchObject({ files: [], ahead: true, netZero: true });
    expect(evidence.modifiedRepositories).toEqual(new Set(["saneca"]));
    expect(evidence.modifiedFiles).toEqual(["saneca/shipped.ts"]);
  });

  it("keeps the honest floor honest on real git: a base missing from the CORRECT store is not a missing checkout", async () => {
    /*
    The checkout is fine; the recorded base is a commit of a DIFFERENT repository, so it is absent from the
    right object store. Re-acquiring cannot restore a missing commit, so this class must stay refused — and
    RUFU-466's matcher, which now admits its neighbour, must still say no to it. Fed from the real capture
    output rather than a paraphrase, so a wording drift cannot quietly widen the matcher.
    */
    fx = buildFixture();
    const healthy = fx.memberWorktree("saneca");
    const strangerBase = fx.bases.stranger!;
    expect(() => git(healthy, "cat-file", "-t", strangerBase)).toThrow();

    const task = taskFor({ saneca: { worktreePath: healthy, branch: BRANCH, baseCommitSha: strangerBase } });
    const store = createStore([task], { autoMerge: false });
    const parked = `AUTO_MERGE_RETRY_REJECTED: ${await landWorkspaceTask(store, task, join(fx.rootDir, "workspace"), {}, {
      mergeAgent: async () => undefined,
      reviewAgent: async () => "REVIEW_VERDICT: approve",
    }).then(() => "", (error: unknown) => String((error as Error).message))}`;

    expect(parked).toContain("workspace-member-base-unresolvable:saneca");
    expect(isWorkspaceMemberCheckoutMissingFailure(parked)).toBe(false);
  });

  it("end to end: the refusal the product wrote parks the card, and the sweep admits it, clears it in place, and keeps the member map", async () => {
    /*
    The whole point of RUFU-466, asserted on one continuous chain with no hand-written sentence:
      1. `landWorkspaceTask` refuses (real capture, real wrapper) — the operator-visible message;
      2. the route-graph prefix is the only thing added, because that is how `task.error` is composed;
      3. `recoverMissingWorktreeReviewFailures` admits it, clears the park IN PLACE, preserves the member
         map — including the vanished member's own entry, the only pointer acquisition has to rebuild from;
      4. the review-family audit row and the History line both name the cause.
    Before this card, step 3 emitted nothing at all: the card just sat there.
    */
    fx = buildFixture();
    const gone = buildVanishedMember(fx);
    const memberEntries = entries(fx, { saneca: join(fx.rootTaskWorktree, "saneca"), [GONE]: gone });
    // Auto-merge eligible on purpose: the sweep withholds an ineligible card, and this test follows the
    // eligible card all the way to its owner. The capture throws long before any push is considered.
    const store = createStore([taskFor(memberEntries)]);

    const finalizeMessage = await landWorkspaceTask(store, store.tasks.get(TASK_ID)!, join(fx.rootDir, "workspace"), {}, {
      mergeAgent: async () => undefined,
      reviewAgent: async () => "REVIEW_VERDICT: approve",
    }).then(() => "", (error: unknown) => String((error as Error).message));
    expect(finalizeMessage).toContain(`workspace-member-worktree-missing:${GONE}`);

    store.updateTask.mockClear();
    store.recordRunAuditEvent.mockClear();
    store.logEntry.mockClear();
    store.tasks.set(TASK_ID, {
      ...store.tasks.get(TASK_ID)!,
      column: "in-review",
      status: "failed",
      error: `AUTO_MERGE_RETRY_REJECTED: ${finalizeMessage}`,
    } as Task);

    const manager = new SelfHealingManager(store, { rootDir: fx.rootDir } as never);
    const recovered = await manager.recoverMissingWorktreeReviewFailures();

    expect(recovered).toBe(1);
    const rows = (store.recordRunAuditEvent.mock.calls as Array<[Record<string, unknown>]>)
      .map(([row]) => row);
    expect(rows.some((row) => row.mutationType === "task:missing-worktree-review")).toBe(true);
    expect(rows.some((row) => row.mutationType === "task:auto-recover-worktree-session-metadata")).toBe(true);

    const live = store.tasks.get(TASK_ID)!;
    expect(live.column).toBe("in-review");
    expect(live.status).toBeNull();
    expect(live.error).toBeNull();
    // Still both entries, still carrying the recorded bases the re-acquisition needs.
    expect(Object.keys(live.workspaceWorktrees ?? {}).sort()).toEqual([GONE, "saneca"]);
    expect(live.workspaceWorktrees?.[GONE]?.baseCommitSha).toBe(fx.bases[GONE]);
    // The real member store is untouched by a recovery that only clears session metadata.
    expect(git(fx.sources[GONE]!, "rev-parse", "--verify", `${BRANCH}^{commit}`)).toBeTruthy();

    const history = (store.logEntry.mock.calls as Array<[string, string]>).map(([, message]) => message);
    expect(history.some((message) => message.includes(`workspace-member-worktree-missing:${GONE}`))).toBe(true);

    /*
    The other half of the same chain, so the pair is stated once against real output: the same parked
    sentence on a card the project's auto-merge policy withholds keeps its park and now records one
    deduped no-action row naming the guard. Before RUFU-466 this card wrote nothing anywhere, in either
    disposition - the reason the gap survived weeks of dashboard attention.
    */
    const held = createStore(
      [taskFor(memberEntries, { status: "failed", error: `AUTO_MERGE_RETRY_REJECTED: ${finalizeMessage}` })],
      { autoMerge: false },
    );
    const heldManager = new SelfHealingManager(held, { rootDir: fx.rootDir } as never);

    expect(await heldManager.recoverMissingWorktreeReviewFailures()).toBe(0);
    const heldRows = (held.recordRunAuditEvent.mock.calls as Array<[Record<string, unknown>]>).map(([row]) => row);
    expect(heldRows.filter((row) => row.mutationType === "task:missing-worktree-review-no-action")).toHaveLength(1);
    expect(held.tasks.get(TASK_ID)!.error).toContain(`workspace-member-worktree-missing:${GONE}`);
  });
});
