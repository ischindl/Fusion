/*
FNXC:WorkspaceTeardownPath 2026-11-27-19:41 (RUFU-537):
End-to-end coverage for a workspace card whose recorded per-repo worktree path is absolute under a project
root the project no longer uses — the shape production reached by editing `central.projects.path` while cards
were terminal. Those cards carried an endless self-healing loop that looked like teardown failure.

The reported reproduction is reproduced here, not paraphrased: a real two-repo fixture (RUFU-425's rule — a
teardown path is measured against a real repository, never a path string), a pointer written under a SECOND
root that stands in for the superseded value, and the sweep run through production code with real git.

Surfaces asserted (RUFU-5893 general invariant, not the one reported case):
- re-anchor: a stale pointer whose replacement checkout the CURRENT root derives is re-pointed, and the next
  pass disposes of it through the ordinary teardown.
- retire: a stale pointer to a directory that is simply gone is retired by metadata plus a metadata-only
  `git worktree prune` of the CURRENT clone, and the card leaves candidacy so it emits nothing further — the
  loop's endpoint. It never issues `git worktree remove` at an address that is not there.
- park: a directory that still exists outside the current root is never deleted (FN-9233), is charged to a
  durable budget, and parks after N identical passes with exactly one operator-readable card sentence and one
  `outcome:"parked"` row.
- durability: the announcement and the budget survive an engine restart — a NEW manager instance, which is
  what a restart is to this sweep — so the symptom cannot return at boot the way RUFU-476's in-memory Set
  allowed.
- the door: manual Retry clears the register, because a park whose number Retry cannot reset has no exit.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  WORKSPACE_TEARDOWN_NOTICE_METADATA_KEY,
  WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS,
  WORKSPACE_TEARDOWN_STALL_METADATA_KEY,
  buildManualRetryResetPatch,
  readWorkspaceTeardownNotice,
  readWorkspaceTeardownStallEpisode,
  readWorkspaceTeardownStallRepos,
  type Task,
  type TaskStore,
} from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";
import { createWorkspaceFixture, hasGit, type WorkspaceFixture } from "./_workspace-fixture.js";
import { createStore, type RecordingStore } from "./_self-healing-store-fake.js";

const describeIfGit = hasGit ? describe : describe.skip;

const TASK_ID = "FN-7101";
const BRANCH = "fusion/fn-7101";

function managerOptions(store: TaskStore, rootDir: string): Record<string, unknown> {
  const enqueueMerge = (taskId: string) => {
    (store as unknown as RecordingStore).enqueued.push(taskId);
    return true;
  };
  return { rootDir, enqueueMerge, clearMergeActive: vi.fn() };
}

/** A manager instance IS an engine lifetime to this sweep: every dedupe it used to keep lived on the instance. */
function newEngine(store: TaskStore, rootDir: string): TeardownCountingEngine {
  return new TeardownCountingEngine(store, managerOptions(store, rootDir) as never);
}

/*
FNXC:WorkspaceTeardownPath 2026-11-27-19:44 (RUFU-537):
Counts git commands on both teardown seams without replacing either, so "this disposition ran no git" is a
measurement and not a tautology — the same reason `self-healing-workspace.test.ts` carries its own counter.
*/
class TeardownCountingEngine extends SelfHealingManager {
  readonly gitCommands: string[] = [];

  protected override async execWorkspaceTeardownGit(command: string, options: { cwd: string; timeout: number }): Promise<{ stdout: string }> {
    this.gitCommands.push(command);
    return super.execWorkspaceTeardownGit(command, options);
  }

  protected override async execBranchProbe(repoRootDir: string, branch: string): Promise<void> {
    this.gitCommands.push("show-ref");
    return super.execBranchProbe(repoRootDir, branch);
  }

  issued(fragment: string): boolean {
    return this.gitCommands.some((command) => command.includes(fragment));
  }
}

function teardownRows(store: ReturnType<typeof createStore>): Array<Record<string, unknown>> {
  return (store.recordRunAuditEvent.mock.calls as Array<[Record<string, unknown>]>)
    .map(([row]) => row)
    .filter((row) => row?.mutationType === "task:reconcile-orphaned-workspace-worktree")
    .map((row) => (row.metadata ?? {}) as Record<string, unknown>);
}

function entryRows(store: ReturnType<typeof createStore>): Array<Record<string, unknown>> {
  return teardownRows(store).filter((row) => row.repo !== "task-directory");
}

function parkedRows(store: ReturnType<typeof createStore>): Array<Record<string, unknown>> {
  return entryRows(store).filter((row) => row.outcome === "parked");
}

/** Card History lines, which is where a refusal sentence is allowed to exist at all. */
function logLines(store: ReturnType<typeof createStore>, fragment: string): string[] {
  const calls = store.logEntry.mock.calls as unknown as Array<[string, string]>;
  return calls.map(([, message]) => message).filter((message) => message.includes(fragment));
}

function workspaceTask(worktreePath: string, extra: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    title: "Workspace task with a stale pointer",
    column: "done",
    branch: BRANCH,
    worktree: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    paused: false,
    workspaceWorktrees: { "repo-a": { worktreePath, branch: BRANCH } },
    settings: { enabledWorkflowSteps: ["code-review"] },
    ...extra,
  } as Task;
}

describeIfGit("workspace teardown against a superseded project root (RUFU-537)", () => {
  let fx: WorkspaceFixture;
  /** Stands in for the OLD `central.projects.path`: a real directory, outside the current root. */
  let staleRoot: string;

  beforeEach(async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    /* Stands in for the OLD `central.projects.path`: a real directory, outside the current root. */
    staleRoot = mkdtempSync(path.join(os.tmpdir(), "fusion-stale-root-"));
  });

  afterEach(() => {
    fx.cleanup();
    rmSync(staleRoot, { recursive: true, force: true });
  });

  it("re-anchors a stale pointer onto the checkout the current root derives, then tears it down", async () => {
    /*
    The pointer says `<oldRoot>/…/repo-a`; the checkout actually exists at `<root>/.fusion/worktrees/fn-7101/repo-a`.
    A pass that treats the recorded string as the address sees a nonexistent path and is one `rm -rf` away from
    reporting success over an undeleted repository — the false-green RUFU-425 measured. The re-anchor must
    re-point first, and must NOT also dispose in the same pass: one pass may not invent an address and then
    delete at it.
    */
    const store = createStore([workspaceTask(path.join(staleRoot, "repo-a"))]);
    const realCheckout = path.join(fx.rootDir, ".fusion", "worktrees", TASK_ID.toLowerCase(), "repo-a");
    fx.git("repo-a", `git worktree add ${realCheckout} HEAD`);

    const first = newEngine(store, fx.rootDir);
    expect(await first.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(first.gitCommands).toHaveLength(0);
    expect(entryRows(store)).toEqual([expect.objectContaining({ repo: "repo-a", success: true, reason: "path-reanchored" })]);
    expect(store.tasks.get(TASK_ID)!.workspaceWorktrees!["repo-a"].worktreePath).toBe(realCheckout);
    expect(existsSync(realCheckout)).toBe(true);

    /* The next pass sees an in-root path and runs the ordinary teardown, which really removes it. */
    const second = newEngine(store, fx.rootDir);
    expect(await second.reconcileOrphanedWorkspaceWorktrees()).toBe(1);
    expect(second.issued("git worktree remove")).toBe(true);
    expect(existsSync(realCheckout)).toBe(false);
    expect(entryRows(store).at(-1)).toMatchObject({ reason: "settled", branchOutcome: "absent" });
  });

  it("retires a stale pointer whose directory is gone with a prune and no removal, and the card stops being a candidate", async () => {
    /*
    This is the reported end state: the path was under the old root and nothing there survives. The pointer is
    metadata, so releasing it is a metadata write; running `git worktree remove` at an address derived from a
    vanished directory is what invented the failure. What DOES run is one `git worktree prune` of the current
    clone: after a `central.projects.path` move the surviving repository still carries a `.git/worktrees/<name>`
    administration entry for the gone path, and because a blanked pointer also removes the card from candidacy,
    no later pass of this sweep or of `reconcileDeletedTaskWorktrees` would ever revisit that address. The
    assertions therefore separate the two commands rather than counting all git work as zero: the retire must
    prune metadata and must never remove content.

    The last block is the one that closes the loop — after retirement the card has no recorded path and no task
    directory, so it is not even a candidate and emits NOTHING. That is the property the pre-fix sweep never
    reached: it re-reported the same retained state forever.
    */
    const staleGone = path.join(staleRoot, "missing", "repo-a");
    /*
    The address is a REAL registered worktree whose directory is then destroyed. A bare nonexistent path would
    let the retire pass while leaving the current clone's stale `.git/worktrees` entry unproven, and the whole
    point of the prune is that entry. Registration also makes `repoRootExists` true for the classifier by
    construction of the fixture, so the verdict reached is `retire-unregistered` and not `repo-root-missing`.
    */
    fx.git("repo-a", `git worktree add ${staleGone} HEAD`);
    rmSync(staleGone, { recursive: true, force: true });
    expect(existsSync(staleGone)).toBe(false);
    const store = createStore([workspaceTask(staleGone)]);
    const manager = newEngine(store, fx.rootDir);

    // The retirement reclaims the stale pointer, so it counts as reclaimed work: a metadata write, not a deletion.
    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(1);
    expect(manager.gitCommands.filter((command) => command.startsWith("git worktree prune"))).toHaveLength(1);
    expect(manager.issued("git worktree remove")).toBe(false);
    expect(entryRows(store)).toEqual([expect.objectContaining({ repo: "repo-a", success: true, reason: "stale-path-retired", pruned: true })]);
    expect(store.tasks.get(TASK_ID)!.workspaceWorktrees!["repo-a"].worktreePath).toBe("");

    const restarted = newEngine(store, fx.rootDir);
    const rowsBefore = teardownRows(store).length;
    expect(await restarted.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(teardownRows(store).length).toBe(rowsBefore);
    expect(restarted.gitCommands).toHaveLength(0);
  });

  it("never deletes a directory that still exists outside the current root, parks it after the budget, and says it once", async () => {
    /*
    Same pointer shape, opposite world: the OLD root's content is still on disk. Deleting it would be deleting
    content under a root the project no longer claims, which FN-9233 forbids ("unproven" is exactly this), and
    re-anchoring is refused because a path OUTSIDE the root can never be an address the current root derives.
    So the only honest disposition is: touch nothing, stop pretending it is actionable, and tell a human.

    Asserted across passes and across restarts, because both halves had to be durable: the budget is what ends
    the loop, and the announcement is what makes the park findable.
    */
    const staleCheckout = path.join(staleRoot, "repo-a");
    mkdirSync(staleCheckout, { recursive: true });
    writeFileSync(path.join(staleCheckout, "unmerged.txt"), "content nobody may delete\n", "utf-8");
    const store = createStore([workspaceTask(staleCheckout)]);

    for (let pass = 0; pass < WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS; pass++) {
      // A fresh manager per pass: a restart must not reset the budget, or the loop restarts at boot.
      const manager = newEngine(store, fx.rootDir);
      expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
      expect(manager.gitCommands).toHaveLength(0);
      expect(existsSync(staleCheckout)).toBe(true);
    }

    expect(parkedRows(store)).toHaveLength(1);
    expect(parkedRows(store)[0]).toMatchObject({ repo: "repo-a", success: false, reason: "out-of-root-existing", stallCount: WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS });
    /*
    Exactly ONE row for the whole episode, not one per pass. The pre-fix sweep re-measured the same refusal on
    every maintenance tick and re-announced it, which is the noise this card exists to remove; the attempts
    before the bound are deliberately silent because an unchanged refusal re-measured is not a state change,
    and `stallCount` on the single parked row is where the number of passes is readable.
    */
    expect(entryRows(store).filter((row) => row.reason === "out-of-root-existing")).toHaveLength(1);

    /* One sentence, on the card, naming an action the operator can actually take. */
    const lines = logLines(store, "is parked after");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("out-of-root-existing");
    /* The refusal sentence must NOT also ride the audit row: metadata stays ids/counts/enums. */
    expect(JSON.stringify(parkedRows(store)[0])).not.toContain("is parked after");

    const after = newEngine(store, fx.rootDir);
    const rowsBefore = teardownRows(store).length;
    expect(await after.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(teardownRows(store).length).toBe(rowsBefore);
    expect(after.gitCommands).toHaveLength(0);
    expect(existsSync(staleCheckout)).toBe(true);
    expect(logLines(store, "is parked after")).toHaveLength(1);
  });

  it("gives the park a door: manual Retry clears the register so the path is examined again", async () => {
    /*
    RUFU-1050 / RUFU-834: a park that reads a number Retry cannot reset has no exit. This asserts the whole
    loop rather than the patch shape — park it, Retry it, and prove the next pass is willing to look again —
    because the register key lives in core precisely so the retry seam can name it, and a key the seam forgot
    to list would be invisible to every other test in this file.
    */
    const staleCheckout = path.join(staleRoot, "repo-a");
    mkdirSync(staleCheckout, { recursive: true });
    const store = createStore([workspaceTask(staleCheckout)]);
    for (let pass = 0; pass < WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS; pass++) {
      await newEngine(store, fx.rootDir).reconcileOrphanedWorkspaceWorktrees();
    }
    expect(readWorkspaceTeardownStallEpisode(store.tasks.get(TASK_ID)!.sourceMetadata, "repo-a")?.stallCount).toBe(WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS);

    const current = store.tasks.get(TASK_ID)!;
    const patch = buildManualRetryResetPatch(current, { mergeRetries: 0, recoveryRetryCount: 0, worktreeSessionRetries: 0 });
    await store.updateTask(TASK_ID, patch as Partial<Task>);

    expect(readWorkspaceTeardownStallEpisode(store.tasks.get(TASK_ID)!.sourceMetadata, "repo-a")).toBeUndefined();
    const manager = newEngine(store, fx.rootDir);
    const rowsBefore = teardownRows(store).length;
    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(teardownRows(store).length).toBeGreaterThan(rowsBefore);
  });

  it("announces an unactionable pointer once per engine lifetime and again only when the disposition changes", async () => {
    /*
    The tail row's replacement, asserted where the noise actually lived. RUFU-476 deduped the `retained-legacy-
    layout` / `retained` row through a Set on the manager, so every restart re-emitted the whole retained
    backlog; the state did not change across a restart, so the row must not either.
    */
    const taskDir = path.join(fx.rootDir, ".fusion", "worktrees", TASK_ID.toLowerCase());
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(path.join(taskDir, "leftover.txt"), "not mine to delete\n", "utf-8");
    const store = createStore([workspaceTask("")]);

    expect(await newEngine(store, fx.rootDir).reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    const first = teardownRows(store).filter((row) => row.repo === "task-directory");
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ success: true, taskDirectoryOutcome: "retained" });
    expect(readWorkspaceTeardownNotice(store.tasks.get(TASK_ID)!.sourceMetadata)?.surfaces.directory).toBe("retained");

    for (let restart = 0; restart < 2; restart++) {
      const before = teardownRows(store).length;
      expect(await newEngine(store, fx.rootDir).reconcileOrphanedWorkspaceWorktrees()).toBe(0);
      expect(teardownRows(store).length).toBe(before);
    }

    /* When the residue is finally cleared away the disposition genuinely changed, and that must be said. */
    rmSync(path.join(taskDir, "leftover.txt"), { force: true });
    expect(await newEngine(store, fx.rootDir).reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    const rows = teardownRows(store).filter((row) => row.repo === "task-directory");
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ taskDirectoryOutcome: "removed" });
    expect(existsSync(taskDir)).toBe(false);
  });

  it("refuses to touch a workspace-root or source-checkout address and says so instead of looping silently", async () => {
    /*
    The RUFU-390 shape: an entry recorded before the root-member fix carries the member's SOURCE checkout (or,
    under that reuse, the workspace root itself) as its task address. Deleting it would destroy the user's own
    clone. The pre-fix behaviour was a `continue` with no row and no sentence, which is how every saneca lane
    went unnoticed for a full interval; the refusal must therefore be VISIBLE and must still delete nothing.
    */
    const store = createStore([workspaceTask(fx.repoPath("repo-a"))]);
    const manager = newEngine(store, fx.rootDir);
    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(manager.gitCommands).toHaveLength(0);
    expect(existsSync(fx.repoPath("repo-a"))).toBe(true);
    expect(entryRows(store)).toEqual([expect.objectContaining({ repo: "repo-a", success: false, reason: "shared-repository-address" })]);
    expect(logLines(store, "shared workspace address")).toHaveLength(1);

    const restarted = newEngine(store, fx.rootDir);
    const before = teardownRows(store).length;
    expect(await restarted.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(teardownRows(store).length).toBe(before);
  });

  it("surfaces a wrong-repo misattribution that used to be a silent continue", async () => {
    /*
    The other half of the two vetoes that ran with no observation point. Ownership here is proven by git's own
    registration rather than by a path string, so the fixture registers a real worktree of repo-b at a path
    repo-a's row claims. The answer must be a refusal anyone can read — and never a deletion at a path that is
    not the claiming repository's to remove.
    */
    const fx2 = await createWorkspaceFixture(["repo-a", "repo-b"]);
    try {
      const claimed = path.join(fx2.rootDir, ".fusion", "worktrees", TASK_ID.toLowerCase(), "repo-a");
      fx2.git("repo-b", `git worktree add ${claimed} HEAD`);
      const store = createStore([workspaceTask(claimed)]);
      const manager = newEngine(store, fx2.rootDir);

      expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
      expect(manager.issued("git worktree remove")).toBe(false);
      expect(existsSync(claimed)).toBe(true);
      expect(entryRows(store)).toEqual([expect.objectContaining({ repo: "repo-a", success: false, reason: "ambiguous-claim" })]);
      expect(logLines(store, "claimed by another repository")).toHaveLength(1);
    } finally {
      fx2.cleanup();
    }
  });

  it("parks EVERY repository of a multi-repo card, says it once each, and then does no git work at all", async () => {
    /*
    FNXC:WorkspaceTeardownPath 2026-11-27-22:26 (RUFU-537):
    The shape production actually reached: the reported saneca card carries THREE member clones, and the sweep
    charges the stall register once per repository ENTRY of the same card in one pass over a KEY-level patch.
    With one episode per card, each sibling's charge replaced the whole register computed from the row read at
    the pass head, so no repository could ever reach the bound; and the one that did reach it had its park
    destroyed by a sibling's next charge, which re-crossed the bound and re-emitted the parked row plus its
    History sentence on every later pass — the flood this card exists to remove, reproduced inside the bound.

    Asserted across FRESH manager instances so the same passes also prove durability: a budget that restarts at
    boot is not a budget. `PARK_AFTER + 3` passes is deliberate — the oscillation the bug produces re-announces
    roughly every fourth pass, so a shorter loop could pass by luck.
    */
    const multi = await createWorkspaceFixture(["repo-a", "repo-b"]);
    try {
      const staleA = path.join(staleRoot, "member-a");
      const staleB = path.join(staleRoot, "member-b");
      for (const dir of [staleA, staleB]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, "unmerged.txt"), "content nobody may delete\n", "utf-8");
      }
      const store = createStore([{
        ...workspaceTask(staleA),
        workspaceWorktrees: {
          "repo-a": { worktreePath: staleA, branch: BRANCH },
          "repo-b": { worktreePath: staleB, branch: BRANCH },
        },
      } as Task]);

      for (let pass = 0; pass < WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS + 3; pass++) {
        const manager = newEngine(store, multi.rootDir);
        expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
        expect(manager.gitCommands).toHaveLength(0);
        // FN-9233: neither superseded root's content is ever touched, by any pass, parked or not.
        expect(existsSync(staleA)).toBe(true);
        expect(existsSync(staleB)).toBe(true);
        /*
        FNXC:WorkspaceTeardownPath 2026-11-27-22:26 (RUFU-537):
        This mid-loop check is what makes the IN-PASS overlay load-bearing. Both entries are charged inside one
        pass against the row read at its head, so a charge that computes from that stale snapshot and writes a
        key-level replace loses the sibling it collided with, and the losing repository's count lags by one pass
        forever. Equal counts after the second pass is the direct measurement of "nothing was lost"; checking
        only the parked end state would not catch it, because a parked entry stops being examined and its count
        freezes either way.
        */
        if (pass === 1) {
          const growing = readWorkspaceTeardownStallRepos(store.tasks.get(TASK_ID)!.sourceMetadata);
          expect(growing["repo-a"]?.stallCount).toBe(2);
          expect(growing["repo-b"]?.stallCount).toBe(2);
        }
      }

      const repos = readWorkspaceTeardownStallRepos(store.tasks.get(TASK_ID)!.sourceMetadata);
      expect(Object.keys(repos).sort()).toEqual(["repo-a", "repo-b"]);
      for (const repoRel of ["repo-a", "repo-b"]) {
        expect(repos[repoRel]).toMatchObject({ repoRel, parked: true, stallCount: WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS });
      }

      /* Exactly ONE parked row and ONE sentence per entry across the whole six-pass episode. */
      expect(parkedRows(store).map((row) => row.repo).sort()).toEqual(["repo-a", "repo-b"]);
      expect(logLines(store, "is parked after")).toHaveLength(2);

      /* A later pass does nothing at all: no git command, no row, no sentence. */
      const after = newEngine(store, multi.rootDir);
      const rowsBefore = teardownRows(store).length;
      expect(await after.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
      expect(teardownRows(store).length).toBe(rowsBefore);
      expect(after.gitCommands).toHaveLength(0);
      expect(logLines(store, "is parked after")).toHaveLength(2);
    } finally {
      multi.cleanup();
    }
  });

  it("announces a tombstone's refusal once per engine lifetime when the row refuses the durable record", async () => {
    /*
    FNXC:WorkspaceTeardownPath 2026-11-27-22:26 (RUFU-537):
    The one case the durable dedupe key structurally cannot serve: a soft-deleted row refuses `updateTask`
    outright (`getSoftDeletedWriteConflictImpl`), so the notice signature can never be stored and an
    emit-unconditional-on-the-write would say the same sentence on every pass — ~4 audit rows and ~4 History
    lines per hour per tombstone, which is the flood this card removes arriving through a different door.
    The sweep must therefore bound the announcement SOMEWHERE even when the row will not hold it, while still
    saying it at least once: the pre-fix behaviour was a bare `continue` that never said anything at all.

    The refusal reached here is the RUFU-390 `shared-repository-address` shape, which is charged to no retry
    budget and so has no other bound to fall back on.
    */
    const store = createStore([workspaceTask(fx.repoPath("repo-a"), { deletedAt: new Date().toISOString(), column: "done" })]);
    store.updateTask.mockImplementation(async () => {
      throw new Error("cannot write to a soft-deleted task");
    });

    /* One manager instance IS one engine lifetime; the sweep runs many passes through that one instance. */
    const engine = newEngine(store, fx.rootDir);
    for (let pass = 0; pass < 4; pass++) {
      expect(await engine.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    }
    expect(entryRows(store)).toHaveLength(1);
    expect(logLines(store, "shared workspace address")).toHaveLength(1);
    // Nothing destructive happened while the announcement stayed bounded.
    expect(engine.issued("git worktree remove")).toBe(false);
    expect(existsSync(fx.repoPath("repo-a"))).toBe(true);

    /*
    A restart says it once more — stated, not hidden. The durable key that would otherwise carry "already
    announced" is exactly what a tombstone cannot hold, so one row per process is the honest bound for this
    lane. It is still two orders of magnitude quieter than the per-pass shape the finding described.
    */
    expect(await newEngine(store, fx.rootDir).reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(entryRows(store)).toHaveLength(2);
  });

  it("keeps the notice record out of run-audit metadata and out of every unrelated card's row", async () => {
    /*
    RUFU-538's boundary check from this side: this card fixes the teardown pointer and its own announcement
    budget; the cross-surface pointers (task.worktree, agent sessions) belong to that other card. Asserting
    that this sweep writes nothing but the entry pointer and its two metadata keys is what keeps the two
    cards from silently overlapping in review.
    */
    const store = createStore([workspaceTask(path.join(staleRoot, "gone", "repo-a"))]);
    await newEngine(store, fx.rootDir).reconcileOrphanedWorkspaceWorktrees();
    const written = store.updateTask.mock.calls.flatMap(([, patch]) => Object.keys((patch ?? {}) as Record<string, unknown>));
    expect(new Set(written)).toEqual(new Set(["sourceMetadataPatch"]));
    const task = store.tasks.get(TASK_ID)!;
    expect(Object.keys(task.sourceMetadata ?? {})).toEqual([WORKSPACE_TEARDOWN_NOTICE_METADATA_KEY, WORKSPACE_TEARDOWN_STALL_METADATA_KEY].filter((key) => key in (task.sourceMetadata ?? {})));
  });
});
