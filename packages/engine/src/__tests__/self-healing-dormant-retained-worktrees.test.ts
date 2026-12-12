/*
FNXC:DormantRetainedRelease 2026-12-12-06:55 (RUFU-753):
Sweep-level regressions for reconcileDormantRetainedWorktrees on real temporary git repositories.

The sweep is the bounded admission control for retained checkouts: one proof wave per pass, a hard
release budget, role-resolved lane exclusion, present-path-only candidates, and an explicit refusal
reason (card History line + deduped audit twin) for every card it did not release. These tests pin
that the release fires on the operator's fixture shape (ignored-only generated directory), that every
refusal class keeps the card's directory, and that the off-switch and the pause gates stop the whole
sweep before any git call.
*/
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Task } from "@fusion/core";
import { activeSessionRegistry, executingTaskLock } from "../agents/active-session-registry.js";
import { SelfHealingManager } from "../self-healing.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const tempDirs: string[] = [];
afterEach(() => {
  activeSessionRegistry.clear();
  executingTaskLock.release("RUFU-753-SWEEP");
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => activeSessionRegistry.clear());

function createRepository(): string {
  const root = mkdtempSync(join(tmpdir(), "rufu-753-sweep-"));
  tempDirs.push(root);
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "README.md"), "root\n");
  git(root, "add", "README.md");
  git(root, "commit", "-m", "initial");
  return root;
}

/** A holder worktree in the operator's shape: one commit ahead, generated ignored directory. */
function createHolderWorktree(root: string, taskId: string, opts: { dirty?: boolean } = {}): {
  worktreePath: string;
  branch: string;
} {
  const branch = `fusion/${taskId.toLowerCase()}`;
  const worktreePath = join(root, ".fusion", "worktrees", taskId.toLowerCase());
  mkdirSync(join(root, ".fusion", "worktrees"), { recursive: true });
  git(root, "worktree", "add", "-b", branch, worktreePath, "main");
  writeFileSync(join(worktreePath, ".gitignore"), ".gate-bundle/\n");
  git(worktreePath, "add", ".gitignore");
  git(worktreePath, "commit", "-m", "chore: branch work");
  // The generated ignored directory mirrors packages/core/.gate-bundle/ exactly: dot-prefixed,
  // generated output, covered by a committed ignore rule, NOT in the regenerable allowlist.
  mkdirSync(join(worktreePath, ".gate-bundle"), { recursive: true });
  writeFileSync(join(worktreePath, ".gate-bundle", "bundle.js"), "// generated\n");
  if (opts.dirty) writeFileSync(join(worktreePath, "WIP.txt"), "uncommitted operator work\n");
  return { worktreePath, branch };
}

function card(id: string, patch: Partial<Task> = {}): Task {
  /*
  FNXC:DormantRetainedRelease 2026-12-12-07:02 (RUFU-753):
  Default cards are ONE HOUR old: the primitive's grace window protects cards touched inside the
  last 30 minutes (a just-planned todo card may still be about to acquire its checkout), so a test
  card that must be RELEASED has to sit outside that window. Tests asserting the grace refusal
  override updatedAt with a fresh stamp explicitly.
  */
  const now = new Date(Date.now() - 60 * 60_000).toISOString();
  return {
    id,
    title: id,
    description: "",
    column: "todo",
    status: null,
    dependencies: [],
    steps: [],
    log: [],
    paused: false,
    createdAt: now,
    updatedAt: now,
    ...patch,
  } as Task;
}

interface SweepStore {
  store: any;
  tasks: Map<string, Task>;
  auditRows: Array<Record<string, unknown>>;
  historyLines: Array<{ taskId: string; action: string }>;
}

function buildStore(root: string, tasks: Task[], settings: Record<string, unknown> = {}): SweepStore {
  const tasksById = new Map(tasks.map((task) => [task.id, { ...task }]));
  const auditRows: Array<Record<string, unknown>> = [];
  const historyLines: Array<{ taskId: string; action: string }> = [];
  const store = {
    getRootDir: () => root,
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false, ...settings })),
    listTasks: vi.fn(async () => [...tasksById.values()]),
    getTask: vi.fn(async (id: string) => tasksById.get(id) ?? null),
    updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      const live = tasksById.get(id);
      if (!live) return null;
      Object.assign(live, patch);
      return live;
    }),
    mergeWorkspaceWorktreeEntry: vi.fn(async (id: string, key: string, patch: Record<string, unknown>) => {
      const live = tasksById.get(id);
      if (!live) return null;
      const entries = { ...((live as any).workspaceWorktrees ?? {}) };
      entries[key] = { ...(entries[key] ?? {}), ...patch };
      (live as any).workspaceWorktrees = entries;
      return live;
    }),
    logEntry: vi.fn(async (taskId: string, action: string) => {
      historyLines.push({ taskId, action });
    }),
    logEntryOnce: vi.fn(async (taskId: string, input: { action: string }) => {
      historyLines.push({ taskId, action: input.action });
      return true;
    }),
    recordRunAuditEvent: vi.fn(async (input: Record<string, unknown>) => {
      auditRows.push(input);
      return { accepted: true, queued: false, spilled: false, queueDepth: 0 };
    }),
    // FNXC:MergeFixtureStoreSurface 2026-12-12-07:15 (RUFU-919): batchWorkflowIrCache() reads
    // store.workflowDefinitionEpoch() unguarded; a fake without it dies inside the sweep's own catch.
    workflowDefinitionEpoch: vi.fn(() => 0),
  };
  return { store, tasks: tasksById, auditRows, historyLines };
}

describe("reconcileDormantRetainedWorktrees (real git)", () => {
  it("releases a dormant retained checkout and clears only the path fields", async () => {
    const root = createRepository();
    const { worktreePath, branch } = createHolderWorktree(root, "RUFU-753-A");
    const task = card("RUFU-753-A", { worktree: worktreePath, branch });
    const h = buildStore(root, [task]);
    const manager = new SelfHealingManager(h.store, { rootDir: root });

    const released = await manager.reconcileDormantRetainedWorktrees();

    expect(released).toBe(1);
    expect(existsSync(worktreePath)).toBe(false);
    // The singular path field is cleared; the branch survives so the next run re-acquires from it.
    const live = h.tasks.get("RUFU-753-A")!;
    expect(live.worktree).toBeNull();
    expect(live.branch).toBe(branch);
    // The released audit row: ids/counts/fixed enums only, the ignored-only discard is visible.
    const row = h.auditRows.find((r) => r.mutationType === "task:reconcile-dormant-retained-worktrees");
    expect(row).toBeDefined();
    expect(row!.metadata).toEqual(expect.objectContaining({
      taskId: "RUFU-753-A",
      outcome: "released",
      releasedCount: 1,
      ignoredOnlyDiscarded: true,
      contentClasses: ["durable-ignored"],
    }));
    // The card's History announces the release.
    expect(h.historyLines.some((line) => line.taskId === "RUFU-753-A" && /Released 1 dormant retained worktree/.test(line.action))).toBe(true);
  }, 60_000);

  it("refuses a dirty card: directory intact, fixed reason on History and a deduped no-action row", async () => {
    const root = createRepository();
    const { worktreePath, branch } = createHolderWorktree(root, "RUFU-753-B", { dirty: true });
    const task = card("RUFU-753-B", { worktree: worktreePath, branch });
    const h = buildStore(root, [task]);
    const manager = new SelfHealingManager(h.store, { rootDir: root });

    const released = await manager.reconcileDormantRetainedWorktrees();

    expect(released).toBe(0);
    expect(existsSync(worktreePath)).toBe(true);
    const live = h.tasks.get("RUFU-753-B")!;
    expect(live.worktree).toBe(worktreePath);
    const row = h.auditRows.find((r) => r.mutationType === "task:reconcile-dormant-retained-worktrees-no-action");
    expect(row).toBeDefined();
    expect((row!.metadata as any).reason).toBe("deliverable-content");
    expect(h.historyLines.some((line) => line.taskId === "RUFU-753-B")).toBe(true);
  }, 60_000);

  it("skips WIP-lane, paused, failed, and merge-active cards without touching them", async () => {
    const root = createRepository();
    const wip = createHolderWorktree(root, "RUFU-753-WIP");
    const paused = createHolderWorktree(root, "RUFU-753-PAUSED");
    const failed = createHolderWorktree(root, "RUFU-753-FAILED");
    const merging = createHolderWorktree(root, "RUFU-753-MERGING");
    const tasks = [
      card("RUFU-753-WIP", { column: "in-progress", worktree: wip.worktreePath, branch: wip.branch }),
      card("RUFU-753-PAUSED", { paused: true, worktree: paused.worktreePath, branch: paused.branch }),
      card("RUFU-753-FAILED", { status: "failed", worktree: failed.worktreePath, branch: failed.branch }),
      card("RUFU-753-MERGING", { status: "merging", worktree: merging.worktreePath, branch: merging.branch }),
    ];
    const h = buildStore(root, tasks);
    const manager = new SelfHealingManager(h.store, { rootDir: root });

    const released = await manager.reconcileDormantRetainedWorktrees();

    expect(released).toBe(0);
    expect(existsSync(wip.worktreePath)).toBe(true);
    expect(existsSync(paused.worktreePath)).toBe(true);
    expect(existsSync(failed.worktreePath)).toBe(true);
    expect(existsSync(merging.worktreePath)).toBe(true);
    expect(h.store.updateTask).not.toHaveBeenCalled();
  }, 60_000);

  it("honours the project off-switch before any git call", async () => {
    const root = createRepository();
    const holder = createHolderWorktree(root, "RUFU-753-OFF");
    const task = card("RUFU-753-OFF", { worktree: holder.worktreePath, branch: holder.branch });
    const h = buildStore(root, [task], { dormantRetainedWorktreeReleaseEnabled: false });
    const manager = new SelfHealingManager(h.store, { rootDir: root });

    const released = await manager.reconcileDormantRetainedWorktrees();

    expect(released).toBe(0);
    expect(existsSync(holder.worktreePath)).toBe(true);
    expect(h.store.listTasks).not.toHaveBeenCalled();
    expect(h.auditRows).toHaveLength(0);
  }, 60_000);

  it("honours the engine pause gate", async () => {
    const root = createRepository();
    const holder = createHolderWorktree(root, "RUFU-753-PAUSE");
    const task = card("RUFU-753-PAUSE", { worktree: holder.worktreePath, branch: holder.branch });
    const h = buildStore(root, [task], { enginePaused: true });
    const manager = new SelfHealingManager(h.store, { rootDir: root });

    const released = await manager.reconcileDormantRetainedWorktrees();

    expect(released).toBe(0);
    expect(existsSync(holder.worktreePath)).toBe(true);
    expect(h.store.listTasks).not.toHaveBeenCalled();
  }, 60_000);

  it("holds a card inside its grace window and announces it once per window", async () => {
    const root = createRepository();
    const holder = createHolderWorktree(root, "RUFU-753-GRACE");
    const fresh = new Date().toISOString();
    const task = card("RUFU-753-GRACE", { worktree: holder.worktreePath, branch: holder.branch, updatedAt: fresh });
    const h = buildStore(root, [task]);
    const manager = new SelfHealingManager(h.store, { rootDir: root });

    const first = await manager.reconcileDormantRetainedWorktrees();
    expect(first).toBe(0);
    expect(existsSync(holder.worktreePath)).toBe(true);
    const row = h.auditRows.find((r) => r.mutationType === "task:reconcile-dormant-retained-worktrees-no-action");
    expect(row).toBeDefined();
    expect((row!.metadata as any).reason).toBe("grace-window");

    // The keyed dedupe: a second pass in the same window writes no second no-action row.
    const before = h.auditRows.length;
    await manager.reconcileDormantRetainedWorktrees();
    expect(h.auditRows.length).toBe(before);
  }, 60_000);

  it("never treats a vanished path as a release verdict", async () => {
    const root = createRepository();
    const task = card("RUFU-753-GONE", {
      worktree: join(root, ".fusion", "worktrees", "rufu-753-gone"),
      branch: "fusion/rufu-753-gone",
    });
    const h = buildStore(root, [task]);
    const manager = new SelfHealingManager(h.store, { rootDir: root });

    const released = await manager.reconcileDormantRetainedWorktrees();

    expect(released).toBe(0);
    expect(h.store.updateTask).not.toHaveBeenCalled();
    expect(h.auditRows).toHaveLength(0);
  }, 60_000);

  it("bounds a pass: at most three releases per sweep even with a larger eligible population", async () => {
    const root = createRepository();
    const tasks: Task[] = [];
    for (const id of ["RUFU-753-C1", "RUFU-753-C2", "RUFU-753-C3", "RUFU-753-C4", "RUFU-753-C5"]) {
      const holder = createHolderWorktree(root, id);
      tasks.push(card(id, { worktree: holder.worktreePath, branch: holder.branch }));
    }
    const h = buildStore(root, tasks);
    const manager = new SelfHealingManager(h.store, { rootDir: root });

    const released = await manager.reconcileDormantRetainedWorktrees();

    expect(released).toBe(3);
    const removed = tasks.slice(0, 3).filter((t) => !existsSync(t.worktree!));
    expect(removed).toHaveLength(3);
  }, 120_000);
});