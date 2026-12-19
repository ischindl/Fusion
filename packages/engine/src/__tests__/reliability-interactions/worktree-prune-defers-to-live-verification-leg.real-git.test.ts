/*
FNXC:VerificationLegLiveness 2026-12-18-20:50 (RUFU-1048 Step 4):
Repro B's real-git symptom test. A real worktree, a real live child process running inside it, and
a durable leg record naming the child pid make each reclaim/reap pass SKIP with a visible reason:
the idle sweep (through the isCandidateWorktreeLive hook both sweeps share), cap enforcement,
cleanupOrphanedWorktrees, and boot-time reapOrphanWorktrees. The dead-pid counterpart proves the
same passes still reclaim when the OS says the process is gone — the pid probe is the authority,
never the record's presence. Every wait is bounded: children are signalled in afterEach and liveness
is read with process.kill(pid, 0), never polled.
*/
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createVerificationLegRecord,
  lookupVerificationLegForPath,
  writeVerificationLegRecord,
} from "@fusion/core";
import { RemovalReason, removeWorktree } from "../../worktree/worktree-backend.js";
import { cleanupOrphanedWorktrees, reapOrphanWorktrees, scanIdleWorktrees } from "../../worktree/worktree-pool.js";
import { SelfHealingManager } from "../../self-healing.js";
import { git, hasGit } from "./_helpers.js";

async function pathExists(path: string): Promise<boolean> {
  try {
    await realpath(path);
    return true;
  } catch {
    return false;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasGit)("reliability interactions: prune defers to a live verification leg", () => {
  const roots: string[] = [];
  const children: ChildProcess[] = [];

  afterEach(async () => {
    for (const child of children.splice(0)) {
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
    }
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function setupRepo(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "fusion-leg-prune-"));
    roots.push(root);
    git(root, "git init -b main");
    git(root, 'git config user.email "test@example.com"');
    git(root, 'git config user.name "Test User"');
    await writeFile(join(root, "README.md"), "# repo\n", "utf-8");
    git(root, "git add README.md");
    git(root, 'git commit -m "init"');
    await mkdir(join(root, ".worktrees"), { recursive: true });
    return root;
  }

  async function createWorktree(root: string, name: string): Promise<string> {
    const worktreePath = join(root, ".worktrees", name);
    git(root, `git worktree add -b ${JSON.stringify(`fusion/${name}`)} ${JSON.stringify(worktreePath)}`);
    return worktreePath;
  }

  /** A real process living inside the checkout — the exact shape the defect lost. */
  function spawnLiveChild(cwd: string): ChildProcess {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], {
      cwd,
      stdio: "ignore",
    });
    children.push(child);
    return child;
  }

  async function writeLiveRecord(root: string, worktreePath: string, taskId: string, childPid: number | undefined): Promise<void> {
    const worktreesDir = await realpath(join(root, ".worktrees"));
    const written = await writeVerificationLegRecord({
      worktreesDir,
      path: worktreePath,
      record: createVerificationLegRecord({
        taskId,
        cwd: worktreePath,
        lane: "test",
        childPid,
        enginePid: process.pid,
      }),
    });
    expect(written.ok, `leg record write must succeed: ${JSON.stringify(written)}`).toBe(true);
  }

  async function readRecord(root: string, worktreePath: string) {
    const worktreesDir = await realpath(join(root, ".worktrees"));
    return lookupVerificationLegForPath({ worktreesDir, path: worktreePath });
  }

  function makeSweepStore(tasks: Array<Record<string, unknown>>) {
    const settings = {
      autoMerge: true,
      globalPause: false,
      enginePaused: false,
      baseBranch: "main",
      mergeStrategy: "direct",
      autoRecovery: { mode: "deterministic-only", maxRetries: 3 },
    } as Record<string, unknown>;
    const logEntries: Array<{ taskId: string; entry: Record<string, unknown> }> = [];
    const store = {
      getSettings: vi.fn(async () => settings),
      listTasks: vi.fn(async () => tasks),
      listWorkflowWorkItemsForTask: vi.fn(async () => []),
      logEntry: vi.fn(async (taskId: string, message: string) => {
        logEntries.push({ taskId, entry: { action: message } });
      }),
      logEntryOnce: vi.fn(async (taskId: string, entry: Record<string, unknown>) => {
        logEntries.push({ taskId, entry });
        return true;
      }),
      recordRunAuditEvent: vi.fn(async () => undefined),
      appendAgentLog: vi.fn(async () => undefined),
      updateTask: vi.fn(async () => undefined),
      updateSettings: vi.fn(async () => settings),
      // check-merge-fixture-store-surface: production reads this during a pass; the honest neutral
      // value is a constant epoch (these tests never sync a workflow definition mid-pass).
      workflowDefinitionEpoch: () => 0,
    };
    return { store, logEntries, settings };
  }

  it("the idle sweep excludes a checkout with a live recorded leg and narrates the skip on the card", async () => {
    const root = await setupRepo();
    const worktreePath = await createWorktree(root, "live-leg-idle");
    const child = spawnLiveChild(worktreePath);
    expect(child.pid, "live child must have a pid").toBeGreaterThan(0);
    await writeLiveRecord(root, worktreePath, "RUFU-1048", child.pid);

    // The task is DONE: without the leg fence the sweep would reclaim its checkout.
    const task = {
      id: "RUFU-1048",
      column: "done",
      worktree: worktreePath,
      branch: "fusion/live-leg-idle",
      status: null,
      userPaused: false,
      pausedReason: null,
      checkedOutBy: null,
      executionStartedAt: null,
    };
    const { store, logEntries } = makeSweepStore([task]);
    const manager = new SelfHealingManager(store as never, { rootDir: root } as never);
    try {
      const cleaned = await (manager as unknown as { cleanupOrphans(): Promise<number> }).cleanupOrphans();
      expect(cleaned).toBe(0);
      // Repro B's four assertions: directory, child, recorded pid, observable reason.
      expect(await pathExists(worktreePath)).toBe(true);
      expect(pidAlive(child.pid!)).toBe(true);
      const lookup = await readRecord(root, worktreePath);
      expect(lookup.status).toBe("record");
      if (lookup.status === "record") expect(lookup.record.childPid).toBe(child.pid);
      const narration = logEntries.find((entry) => String(entry.entry.action ?? "").includes("live verification leg"));
      expect(narration, "the skip must be narrated on the card").toBeDefined();
    } finally {
      manager.stop();
    }
  });

  it("cap enforcement keeps a checkout a live leg names", async () => {
    const root = await setupRepo();
    const worktreePath = await createWorktree(root, "live-leg-cap");
    const child = spawnLiveChild(worktreePath);
    await writeLiveRecord(root, worktreePath, "RUFU-1048", child.pid);

    const task = {
      id: "RUFU-1048",
      column: "done",
      worktree: worktreePath,
      branch: "fusion/live-leg-cap",
      status: null,
      userPaused: false,
      pausedReason: null,
      checkedOutBy: null,
      executionStartedAt: null,
    };
    const { store, settings } = makeSweepStore([task]);
    // cap = (maxWorktrees ?? 4) * 2; 0 forces enforcement with exactly one directory present.
    settings.maxWorktrees = 0;
    const manager = new SelfHealingManager(store as never, { rootDir: root } as never);
    try {
      await (manager as unknown as { enforceWorktreeCap(): Promise<void> }).enforceWorktreeCap();
      expect(await pathExists(worktreePath)).toBe(true);
      expect(pidAlive(child.pid!)).toBe(true);
      const lookup = await readRecord(root, worktreePath);
      expect(lookup.status).toBe("record");
    } finally {
      manager.stop();
    }
  });

  it("cleanupOrphanedWorktrees refuses over a live leg instead of removing the checkout", async () => {
    const root = await setupRepo();
    const worktreePath = await createWorktree(root, "live-leg-cleanup");
    const child = spawnLiveChild(worktreePath);
    await writeLiveRecord(root, worktreePath, "RUFU-1048", child.pid);

    // No tasks: the registered worktree is an orphan candidate the moment the board forgets it.
    const { store } = makeSweepStore([]);
    const cleaned = await cleanupOrphanedWorktrees(root, store as never);

    expect(cleaned).toBe(0);
    expect(await pathExists(worktreePath)).toBe(true);
    expect(pidAlive(child.pid!)).toBe(true);
    const lookup = await readRecord(root, worktreePath);
    expect(lookup.status).toBe("record");
    if (lookup.status === "record") expect(lookup.record.childPid).toBe(child.pid);
  });

  it("cleanupOrphanedWorktrees removes the same checkout once the recorded pid is dead", async () => {
    const root = await setupRepo();
    const worktreePath = await createWorktree(root, "dead-leg-cleanup");
    // A child that exits immediately: its pid is dead before the pass runs. (Pid reuse between
    // exit and the probe is the only theoretical hazard here and is accepted in this fixture.)
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { cwd: worktreePath, stdio: "ignore" });
    children.push(child);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("child did not exit within 10s")), 10_000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
    expect(pidAlive(child.pid!)).toBe(false);
    await writeLiveRecord(root, worktreePath, "RUFU-1048", child.pid);

    const { store } = makeSweepStore([]);
    const cleaned = await cleanupOrphanedWorktrees(root, store as never);

    expect(cleaned).toBe(1);
    expect(await pathExists(worktreePath)).toBe(false);
  });

  it("boot reap skips a dangling-pointer directory with a live leg and reaps it once the pid is dead", async () => {
    const root = await setupRepo();

    // Live leg: a half-initialized directory (dangling .git pointer) with a real process inside.
    const liveDir = join(root, ".worktrees", "dangling-live");
    await mkdir(liveDir, { recursive: true });
    await writeFile(join(liveDir, ".git"), `gitdir: ${join(root, ".git", "worktrees", "missing-admin")}\n`, "utf-8");
    const liveChild = spawnLiveChild(liveDir);
    await writeLiveRecord(root, liveDir, "RUFU-1048", liveChild.pid);

    // Dead-leg counterpart: same shape, pid exited.
    const deadDir = join(root, ".worktrees", "dangling-dead");
    await mkdir(deadDir, { recursive: true });
    await writeFile(join(deadDir, ".git"), `gitdir: ${join(root, ".git", "worktrees", "missing-admin-2")}\n`, "utf-8");
    const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { cwd: deadDir, stdio: "ignore" });
    children.push(deadChild);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("child did not exit within 10s")), 10_000);
      deadChild.once("exit", () => { clearTimeout(timer); resolve(); });
    });
    expect(pidAlive(deadChild.pid!)).toBe(false);
    await writeLiveRecord(root, deadDir, "RUFU-1048", deadChild.pid);

    const removed = await reapOrphanWorktrees(root);

    // Only the dead-leg directory is reaped; the live one is skipped with the reason on the log.
    expect(removed).toBe(1);
    expect(await pathExists(liveDir)).toBe(true);
    expect(pidAlive(liveChild.pid!)).toBe(true);
    expect(await pathExists(deadDir)).toBe(false);
    // The live record survives the pass untouched.
    const lookup = await readRecord(root, liveDir);
    expect(lookup.status).toBe("record");
    if (lookup.status === "record") expect(lookup.record.childPid).toBe(liveChild.pid);
    // And the container itself is never mistaken for a worktree candidate.
    const containerEntries = readdirSync(join(root, ".worktrees"));
    expect(containerEntries).toContain(".fusion-verification-legs");
  });

  it("removeWorktree with a maintenance reason refuses the live-leg checkout (gate inheritance)", async () => {
    const root = await setupRepo();
    const worktreePath = await createWorktree(root, "live-leg-gate");
    const child = spawnLiveChild(worktreePath);
    await writeLiveRecord(root, worktreePath, "RUFU-1048", child.pid);

    await expect(
      removeWorktree({ rootDir: root, worktreePath, settings: {}, reason: RemovalReason.SelfHealingReclaim }),
    ).rejects.toThrow(/live verification leg/);

    expect(await pathExists(worktreePath)).toBe(true);
    expect(pidAlive(child.pid!)).toBe(true);
    expect(existsSync(worktreePath)).toBe(true);
  });
});