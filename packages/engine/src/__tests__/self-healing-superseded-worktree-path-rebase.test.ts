/*
FNXC:WorktreePathRebase 2026-12-16-06:38 (RUFU-538):
Coverage for the pointer-rebase half of "a persisted worktree path is a claim about the past, never an
address". A `central.projects.path` change leaves every card's `task.worktree` /
`workspaceWorktrees[repo].worktreePath` naming an absolute address under the ABANDONED root; every other
persisted-pointer consumer (deleted-task cleanup, overlap-wait identity equality, reset planning,
finalization teardown) then reads a dead address.

The reported production symptom is reproduced here deterministically, without real git: the sweep issues
ZERO git subprocesses, so the fixture is plain filesystem layout — an old root standing in for the
superseded value and a current root carrying the real checkout the current layout derives.

Surfaces asserted (RUFU-5893 general invariant, not the one reported case):
- rebase: a dead managed pointer whose current-layout candidate exists is rewritten ONCE, durably, with
  exactly one `task:reconcile-stale-worktree-path` row whose metadata is ids/outcomes-only — a path never
  enters a row, a message, or a History dedupe key.
- quiet loop (the case-1/2 symptom assertion): a SECOND pass writes zero rows, and the following reclaim
  pass writes zero `git-teardown-failed` rows for the card — the operator proved this by hand with a
  manual `git worktree prune`, and the pass must now reach it without one.
- conservatism: in-root, existing-directory, missing-derived, sibling-group, container-segment,
  worktrunk/custom, placeholder, and configured-`worktreesDir` shapes are never rebased.
- vetoes: RUFU-537's set verbatim, plus the ambiguous-claim refusal for two rows naming one path.
- sink health: an absent, throwing, rejecting, hanging and late-settling audit sink all leave the pointer
  write and the pass count identical (FN-9175).
- registration: the pass is ordered BEFORE both reclaim-owning passes at both registration sites, proved
  from the source text so a future reorder fails here.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { activeSessionRegistry } from "../agents/active-session-registry.js";
import { type Task, type TaskStore } from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";
import { createStore, type RecordingStore } from "./_self-healing-store-fake.js";

const TASK_ID = "FN-7538";
const LOWER_ID = TASK_ID.toLowerCase();
const BRANCH = "fusion/fn-7538";

function managerOptions(store: TaskStore, rootDir: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    rootDir,
    enqueueMerge: (taskId: string) => {
      (store as unknown as RecordingStore).enqueued.push(taskId);
      return true;
    },
    clearMergeActive: vi.fn(),
    ...extra,
  };
}

/**
 * Counts git commands on the teardown seams without replacing either, so "the quiet loop issues no git
 * work at the superseded address" is a measurement and not a tautology. The teardown seam is a NO-OP
 * success EXCEPT `git worktree list --porcelain`, which must honestly answer with the entry's own
 * registered path: the reclaim sweep treats an unlisted directory as not-this-card's-to-remove and
 * refuses with `ambiguous-claim` (RUFU-537), which would be a correct refusal of a dishonest fake.
 * The branch probe stays a no-op resolve = branch absent. No real git binary runs in this suite (FN-5048).
 */
class TeardownCountingEngine extends SelfHealingManager {
  readonly gitCommands: string[] = [];

  protected override async execWorkspaceTeardownGit(command: string): Promise<{ stdout: string }> {
    this.gitCommands.push(command);
    if (command.includes("worktree list")) {
      // The rebased checkout is the entry's own registered worktree under the CURRENT root.
      const owned = path.join(this.options.rootDir, ".fusion", "worktrees", LOWER_ID, "repo-a");
      return { stdout: `worktree ${owned}\nHEAD ${"0".repeat(40)}\nbranch refs/heads/${BRANCH}\n\n` };
    }
    if (command.includes("worktree remove")) {
      /*
      The fake performs what real `git worktree remove` performs — the directory goes — so the reclaim
      pass settles honestly instead of reporting `retained-unsettled` over a fake that never removed
      anything. Only this entry's own rebased path may ever be named here.
      */
      const match = /'([^']+)'/.exec(command);
      if (match) rmSync(match[1]!, { recursive: true, force: true });
    }
    return { stdout: "" };
  }

  protected override async execBranchProbe(): Promise<void> {
    this.gitCommands.push("show-ref");
    // Resolving without output is the branch-absent answer: no ref, nothing to protect.
  }
}

function newEngine(store: TaskStore, rootDir: string, extra: Record<string, unknown> = {}): TeardownCountingEngine {
  return new TeardownCountingEngine(store, managerOptions(store, rootDir, extra) as never);
}

function rebaseRows(store: ReturnType<typeof createStore>): Array<Record<string, unknown>> {
  return (store.recordRunAuditEvent.mock.calls as Array<[Record<string, unknown>]>)
    .map(([row]) => row)
    .filter((row) => row?.mutationType === "task:reconcile-stale-worktree-path")
    .map((row) => (row.metadata ?? {}) as Record<string, unknown>);
}

function logLines(store: ReturnType<typeof createStore>, fragment: string): string[] {
  const calls = store.logEntry.mock.calls as unknown as Array<[string, string]>;
  return calls.map(([, message]) => message).filter((message) => message.includes(fragment));
}

function singularTask(worktree: string | null, extra: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    title: "Singular task with a persisted worktree pointer",
    column: "todo",
    branch: BRANCH,
    worktree,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    paused: false,
    settings: { enabledWorkflowSteps: ["code-review"] },
    ...extra,
  } as Task;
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

describe("superseded worktree pointer rebase (RUFU-538)", () => {
  let newRoot: string;
  let oldRoot: string;

  beforeEach(() => {
    newRoot = mkdtempSync(path.join(os.tmpdir(), "fusion-rufu538-new-"));
    /* Stands in for the OLD `central.projects.path`: a real directory the project left behind. */
    oldRoot = mkdtempSync(path.join(os.tmpdir(), "fusion-rufu538-old-"));
    activeSessionRegistry.clear();
  });

  afterEach(() => {
    activeSessionRegistry.clear();
    rmSync(newRoot, { recursive: true, force: true });
    rmSync(oldRoot, { recursive: true, force: true });
    vi.useRealTimers();
  });

  /** The current-layout singular candidate: `<newRoot>/.fusion/worktrees/<lower-id>`. */
  function singularDerivedDir(): string {
    return path.join(newRoot, ".fusion", "worktrees", LOWER_ID);
  }

  /** The current-layout workspace member candidate: `<newRoot>/.fusion/worktrees/<lower-id>/repo-a`. */
  function memberDerivedDir(): string {
    return path.join(newRoot, ".fusion", "worktrees", LOWER_ID, "repo-a");
  }

  it("rebases a dead singular pointer onto the current root once, durably, with one ids/outcomes-only row", async () => {
    /*
    The production shape: `task.worktree` names `<oldRoot>/.fusion/worktrees/<lower-id>`, the directory is
    gone, and the CURRENT layout derives a real checkout at `<newRoot>/.fusion/worktrees/<lower-id>`.
    The write is the singular-pointer relocation precedent (`updateTask(id, { worktree })`) and nothing
    else — no column, status, error, pause, or lifecycle write.
    */
    const deadPointer = path.join(oldRoot, ".fusion", "worktrees", LOWER_ID);
    mkdirSync(singularDerivedDir(), { recursive: true });
    const store = createStore([singularTask(deadPointer)]);

    expect(await newEngine(store, newRoot).reconcileStaleWorktreePaths()).toBe(1);
    expect(store.tasks.get(TASK_ID)!.worktree).toBe(singularDerivedDir());

    const rows = rebaseRows(store);
    expect(rows).toHaveLength(1);
    /*
    The metadata contract is enumerated KEY BY KEY against the documented union in run-audit.ts:
    `{ taskId, surface, repoRelPath?, outcome, priorState, newState }`. No key may hold a path, root
    prefix, pointer, or error prose — asserted by value, not by comment.
    */
    expect(Object.keys(rows[0]!).sort()).toEqual(["newState", "outcome", "priorState", "surface", "taskId"]);
    expect(rows[0]).toMatchObject({ taskId: TASK_ID, surface: "task", outcome: "rebased", priorState: "out-of-root-dead", newState: "in-root" });
    const serialized = JSON.stringify(rows[0]);
    expect(serialized).not.toContain(newRoot);
    expect(serialized).not.toContain(oldRoot);
    expect(serialized).not.toContain(".fusion");

    // The paths belong on the card's History line and in the engine log only.
    expect(logLines(store, "[worktree-path-rebase]")).toHaveLength(1);

    // A second pass sees an in-root pointer: zero rows, zero writes.
    const rowsBefore = rebaseRows(store).length;
    const updatesBefore = store.updateTask.mock.calls.length;
    expect(await newEngine(store, newRoot).reconcileStaleWorktreePaths()).toBe(0);
    expect(rebaseRows(store)).toHaveLength(rowsBefore);
    expect(store.updateTask.mock.calls.length).toBe(updatesBefore);
  });

  it("rebases a dead workspace member pointer through the key-level merge, one row per rebase", async () => {
    /*
    The saneca child shape: `<oldRoot>/.fusion/worktrees/<lower-id>/repo-a`. The member clone exists under
    the current root (the classifier's `repoRootExists` fact) and the derived checkout exists too, so the
    `re-anchor` verdict is earned. The write goes through `mergeWorkspaceWorktreeEntry` with
    `requireExistingEntry: true` — the same writer RUFU-537's re-anchor uses — so a sibling entry cannot
    be clobbered.
    */
    const deadPointer = path.join(oldRoot, ".fusion", "worktrees", LOWER_ID, "repo-a");
    mkdirSync(path.join(newRoot, "repo-a"), { recursive: true });
    mkdirSync(memberDerivedDir(), { recursive: true });
    const messageStore = { sendMessageOnce: vi.fn().mockResolvedValue(undefined) };
    const store = createStore([workspaceTask(deadPointer)], {});

    const manager = newEngine(store, newRoot, { messageStore });
    expect(await manager.reconcileStaleWorktreePaths()).toBe(1);
    expect(store.tasks.get(TASK_ID)!.workspaceWorktrees!["repo-a"].worktreePath).toBe(memberDerivedDir());
    expect(store.mergeWorkspaceWorktreeEntry).toHaveBeenCalledTimes(1);
    expect(store.updateTask).not.toHaveBeenCalled();

    const rows = rebaseRows(store);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ taskId: TASK_ID, surface: "workspace-repo", repoRelPath: "repo-a", outcome: "rebased" });
    expect(JSON.stringify(rows[0])).not.toContain(oldRoot);
    expect(JSON.stringify(rows[0])).not.toContain(newRoot);

    // One windowed mailbox notice per window, counts only — never a path.
    expect(messageStore.sendMessageOnce).toHaveBeenCalledTimes(1);
    const [message, dedupeKey] = messageStore.sendMessageOnce.mock.calls[0] as unknown as [Record<string, unknown>, string];
    expect(message.metadata).toEqual({ rebasedCount: 1 });
    expect(String(message.content)).not.toContain(oldRoot);
    expect(String(message.content)).not.toContain(newRoot);
    expect(String(dedupeKey)).toContain("stale-worktree-path-rebase");
  });

  it("keeps the loop quiet: a second pass writes nothing and the reclaim pass writes no git-teardown-failed row", async () => {
    /*
    The case-1/2 symptom assertion. Production wrote 114 `reason=task-directory` plus 62
    `reason=git-teardown-failed` rows in 90 idle minutes because the reclaim sweep kept measuring the dead
    address; a manual prune silenced it. After the rebase the reclaim pass measures a CURRENT-root address
    and must never produce a failure row for the card at any cadence.
    */
    const deadPointer = path.join(oldRoot, ".fusion", "worktrees", LOWER_ID, "repo-a");
    mkdirSync(path.join(newRoot, "repo-a"), { recursive: true });
    mkdirSync(memberDerivedDir(), { recursive: true });
    const store = createStore([workspaceTask(deadPointer)]);

    expect(await newEngine(store, newRoot).reconcileStaleWorktreePaths()).toBe(1);

    // Second sweep pass: zero rows, zero writes.
    const rowsAfterFirst = rebaseRows(store).length;
    expect(await newEngine(store, newRoot).reconcileStaleWorktreePaths()).toBe(0);
    expect(rebaseRows(store)).toHaveLength(rowsAfterFirst);

    // The following reclaim pass: it may legitimately settle the now-in-root checkout (success), but it
    // must NEVER write a `git-teardown-failed` row and must never issue git work at the superseded address.
    const engine = newEngine(store, newRoot);
    await engine.reconcileOrphanedWorkspaceWorktrees();
    const teardownRows = (store.recordRunAuditEvent.mock.calls as Array<[Record<string, unknown>]>)
      .map(([row]) => row)
      .filter((row) => row?.mutationType === "task:reconcile-orphaned-workspace-worktree")
      .map((row) => (row.metadata ?? {}) as Record<string, unknown>);
    expect(teardownRows.filter((row) => row.success === false || row.reason === "git-teardown-failed")).toEqual([]);
    expect(engine.gitCommands.every((command) => !command.includes(oldRoot))).toBe(true);
    // The checkout that was rebased to now lives in the current root; the superseded directory is untouched.
    expect(existsSync(deadPointer)).toBe(false);
  });

  it("leaves a clean board untouched: no pointers, no rows, no writes", async () => {
    const store = createStore([singularTask(null), workspaceTask("")]);
    const engine = newEngine(store, newRoot);
    expect(await engine.reconcileStaleWorktreePaths()).toBe(0);
    expect(rebaseRows(store)).toHaveLength(0);
    expect(engine.gitCommands).toHaveLength(0);
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.mergeWorkspaceWorktreeEntry).not.toHaveBeenCalled();
  });

  it("refuses the whole board while the project is paused", async () => {
    mkdirSync(singularDerivedDir(), { recursive: true });
    const store = createStore([singularTask(path.join(oldRoot, ".fusion", "worktrees", LOWER_ID))], { globalPause: true });
    expect(await newEngine(store, newRoot).reconcileStaleWorktreePaths()).toBe(0);
    expect(rebaseRows(store)).toHaveLength(0);
  });

  /*
  FNXC:WorktreePathRebase 2026-12-16-06:38 (RUFU-538): the conservatism table. Every case states the exact
  observable — no write, no row — for a shape the rebase may not touch. The shapes come from the task's
  Surface Enumeration data states, not from imagination.
  */
  it.each([
    ["pointer resolves inside the current root", () => {
      const live = singularDerivedDir();
      mkdirSync(live, { recursive: true });
      return singularTask(live);
    }],
    ["legacy .worktrees pointer inside the current root", () => {
      const legacy = path.join(newRoot, ".worktrees", LOWER_ID);
      mkdirSync(legacy, { recursive: true });
      return singularTask(legacy);
    }],
    ["directory exists at the old pointer", () => {
      const stale = path.join(oldRoot, ".fusion", "worktrees", LOWER_ID);
      mkdirSync(stale, { recursive: true });
      return singularTask(stale);
    }],
    ["derived current path is missing too", () => singularTask(path.join(oldRoot, ".fusion", "worktrees", LOWER_ID))],
    ["group segment names a sibling card", () => {
      mkdirSync(singularDerivedDir(), { recursive: true });
      return singularTask(path.join(oldRoot, ".fusion", "worktrees", "fn-other"));
    }],
    ["worktrunk/custom path without a managed marker", () => {
      mkdirSync(singularDerivedDir(), { recursive: true });
      return singularTask(path.join(oldRoot, "proj-worktrees", "fusion-fn-1234"));
    }],
  ])("never rebases: %s", async (_label, makeTask) => {
    const store = createStore([makeTask()]);
    const updatesBefore = store.updateTask.mock.calls.length;
    expect(await newEngine(store, newRoot).reconcileStaleWorktreePaths()).toBe(0);
    expect(rebaseRows(store)).toHaveLength(0);
    expect(store.updateTask.mock.calls.length).toBe(updatesBefore);
  });

  it.each([".ai-merge", ".fusion-recovery", ".fusion-worktree-locks"])(
    "never rebases a container directory: %s",
    async (container) => {
      mkdirSync(singularDerivedDir(), { recursive: true });
      const containerPointer = path.join(oldRoot, ".fusion", "worktrees", container, LOWER_ID);
      const store = createStore([singularTask(containerPointer)]);
      expect(await newEngine(store, newRoot).reconcileStaleWorktreePaths()).toBe(0);
      expect(rebaseRows(store)).toHaveLength(0);
      expect(store.updateTask).not.toHaveBeenCalled();
    },
  );

  it("never rebases a legacy .worktrees pointer under the old root when the current layout derives nothing", async () => {
    /*
    The legacy marker is recognized by the managed-shape gate, but with no derived candidate the
    classifier answers `retire-unregistered` — the reclaim sweep owns that verdict, and this pass writes
    nothing for it (its own contract: only `re-anchor` earns a write here).
    */
    const legacyPointer = path.join(oldRoot, ".worktrees", LOWER_ID);
    const store = createStore([singularTask(legacyPointer)]);
    expect(await newEngine(store, newRoot).reconcileStaleWorktreePaths()).toBe(0);
    expect(rebaseRows(store)).toHaveLength(0);
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("never rebases when the configured worktreesDir derives a candidate outside the current root", async () => {
    /*
    A `worktreesDir` configured outside the project root (an absolute path under the superseded root, or a
    `~` placeholder resolving to the home directory) produces a derived candidate that
    `classifyWorkspaceWorktreeTeardownPath` refuses as an anchor. Even with the derived directory
    present, the pointer stays byte-identical: the sweep never re-points onto an address the current root
    does not own.
    */
    const outside = path.join(oldRoot, "custom-wt", LOWER_ID);
    mkdirSync(outside, { recursive: true });
    const store = createStore(
      [singularTask(path.join(oldRoot, ".fusion", "worktrees", LOWER_ID))],
      { worktreesDir: path.join(oldRoot, "custom-wt") },
    );
    expect(await newEngine(store, newRoot).reconcileStaleWorktreePaths()).toBe(0);
    expect(rebaseRows(store)).toHaveLength(0);
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("rebases deterministically when acquisition would honor a configured worktreesDir inside the root", async () => {
    /*
    The other half of the configured-`worktreesDir` contract: the sweep expands `{repo}` with the SAME
    `resolveWorktreesDirLayout` acquisition uses, so the derivation is identical by construction and the
    rebase is earned exactly when it would be for a fresh acquire.
    */
    const store = createStore(
      [singularTask(path.join(oldRoot, ".fusion", "worktrees", LOWER_ID))],
      { worktreesDir: "{repo}-wt-custom" },
    );
    // `{repo}` expands to the basename of the resolution root; the sweep must derive exactly that.
    const derived = path.join(newRoot, `${path.basename(newRoot)}-wt-custom`, LOWER_ID);
    mkdirSync(derived, { recursive: true });
    expect(await newEngine(store, newRoot).reconcileStaleWorktreePaths()).toBe(1);
    expect(store.tasks.get(TASK_ID)!.worktree).toBe(derived);
    expect(rebaseRows(store)).toHaveLength(1);
  });

  it.each([
    "paused",
    "user-paused",
    "recovery-scheduled",
    "raw-path-session",
    "task-session-path",
    "merge-pending",
    "active-merge",
  ])("keeps the pointer byte-identical when the %s veto alone is present", async (veto) => {
    /*
    RUFU-537's veto set, verbatim. Each case starts from a row the positive cases prove rebasable, so
    deleting one guard fails its own row instead of hiding behind another veto.
    */
    mkdirSync(singularDerivedDir(), { recursive: true });
    const deadPointer = path.join(oldRoot, ".fusion", "worktrees", LOWER_ID);
    const extra: Partial<Task> = {};
    const options: Record<string, unknown> = {};
    if (veto === "paused") extra.paused = true;
    if (veto === "user-paused") extra.userPaused = true;
    if (veto === "recovery-scheduled") extra.nextRecoveryAt = new Date(Date.now() + 60_000).toISOString();
    if (veto === "raw-path-session") activeSessionRegistry.registerPath(deadPointer, { taskId: "FN-elsewhere", kind: "executor", ownerKey: "raw" });
    if (veto === "task-session-path") activeSessionRegistry.registerPath(deadPointer, { taskId: TASK_ID, kind: "executor", ownerKey: "task" });
    if (veto === "merge-pending") options.isMergePending = (id: string) => id === TASK_ID;
    if (veto === "active-merge") options.getActiveMergeTaskId = () => TASK_ID;
    const store = createStore([singularTask(deadPointer, extra)]);

    expect(await newEngine(store, newRoot, options).reconcileStaleWorktreePaths()).toBe(0);
    expect(store.tasks.get(TASK_ID)!.worktree).toBe(deadPointer);
    expect(rebaseRows(store)).toHaveLength(0);
  });

  it("refuses BOTH rows when two rows name the same path (ambiguous-claim stays authoritative)", async () => {
    /*
    RUFU-537's `ambiguous-claim` veto is authoritative inside the reclaim sweep and this pass must not
    fight it: a path named by two rows is refused for both, both rows stay visible downstream, and no
    pointer is rewritten.
    */
    mkdirSync(singularDerivedDir(), { recursive: true });
    const sharedPointer = path.join(oldRoot, ".fusion", "worktrees", LOWER_ID);
    const first = singularTask(sharedPointer);
    const second = { ...singularTask(sharedPointer, {}), id: "FN-7539", branch: "fusion/fn-7539" } as Task;
    const store = createStore([first, second]);

    expect(await newEngine(store, newRoot).reconcileStaleWorktreePaths()).toBe(0);
    expect(store.tasks.get(TASK_ID)!.worktree).toBe(sharedPointer);
    expect(store.tasks.get("FN-7539")!.worktree).toBe(sharedPointer);
    expect(rebaseRows(store)).toHaveLength(0);
  });

  it("still lands the repair when the audit sink is absent, throwing, rejecting, hanging or late-settling", async () => {
    /*
    FN-9175 sink health for the new event: telemetry can never alter the repair it reports. Each sink
    variant is measured against the SAME observable — the pointer is rewritten and the pass returns 1 —
    with the row itself allowed to be lost.
    */
    const variants: Array<[string, () => unknown]> = [
      ["absent", () => {
        // Handled per-variant below by deleting the seam entirely.
        return undefined;
      }],
      ["throwing", () => () => { throw new Error("sink down"); }],
      ["rejecting", () => () => Promise.reject(new Error("sink down"))],
      ["hanging", () => () => new Promise<never>(() => {})],
      ["late-settling", () => () => new Promise((resolve) => setTimeout(() => resolve(undefined), 2_500))],
    ];

    for (const [label, makeSink] of variants) {
      mkdirSync(singularDerivedDir(), { recursive: true });
      const deadPointer = path.join(oldRoot, ".fusion", "worktrees", LOWER_ID);
      const store = createStore([singularTask(deadPointer)]);
      const seam = store as unknown as { recordRunAuditEvent?: unknown };
      if (label === "absent") {
        delete seam.recordRunAuditEvent;
      } else {
        seam.recordRunAuditEvent = makeSink();
      }
      vi.useRealTimers();
      if (label === "hanging" || label === "late-settling") {
        vi.useFakeTimers();
        const sweep = newEngine(store, newRoot).reconcileStaleWorktreePaths();
        await vi.advanceTimersByTimeAsync(3_000);
        expect(await sweep).toBe(1);
        vi.useRealTimers();
      } else {
        expect(await newEngine(store, newRoot).reconcileStaleWorktreePaths()).toBe(1);
      }
      expect(store.tasks.get(TASK_ID)!.worktree, `sink ${label}`).toBe(singularDerivedDir());
    }
  });

  it("registers the pass before both reclaim-owning passes at both registration sites", () => {
    /*
    Step 3's ordering obligation, proved from the source text (the sibling tests' source-slice idiom): a
    future reorder that puts the rebase AFTER `reconcile-orphaned-workspace-worktrees` or
    `reconcile-deleted-task-worktrees` hands those passes a stale pointer again, which is the exact defect
    this card exists to remove.
    */
    const source = readFileSync(fileURLToPath(new URL("../self-healing.ts", import.meta.url)), "utf-8");
    const rebaseOccurrences = source.split('name: "reconcile-stale-worktree-paths"').length - 1;
    expect(rebaseOccurrences).toBe(2); // startup recovery + maintenance batch 2
    const firstRebase = source.indexOf('name: "reconcile-stale-worktree-paths"');
    const lastRebase = source.lastIndexOf('name: "reconcile-stale-worktree-paths"');
    const deletedTaskIdx = source.indexOf('name: "reconcile-deleted-task-worktrees"');
    const orphanIdx = source.indexOf('name: "reconcile-orphaned-workspace-worktrees"');
    const batch2Idx = source.indexOf("const batch2Fns");
    expect(firstRebase).toBeGreaterThan(-1);
    expect(deletedTaskIdx).toBeGreaterThan(-1);
    expect(orphanIdx).toBeGreaterThan(-1);
    expect(batch2Idx).toBeGreaterThan(-1);
    // Startup: the rebase entry sits immediately before the deleted-task cleanup entry.
    expect(firstRebase).toBeLessThan(deletedTaskIdx);
    // Batch 2: the rebase entry sits inside batch2Fns and before the reclaim sweep entry.
    expect(batch2Idx).toBeLessThan(lastRebase);
    expect(lastRebase).toBeLessThan(orphanIdx);
  });
});