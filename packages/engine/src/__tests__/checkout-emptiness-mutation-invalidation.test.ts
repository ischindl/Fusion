/*
FNXC:CheckoutEmptinessInvalidation 2026-10-02-05:47 (RUFU-487 step 1):
`invalidatePath`/`invalidateAll` existed with no production caller, so the 10s TTL was the ONLY freshness
mechanism for a verdict that gates whether a dormant lease may be downgraded. These tests pin the invariant
that made the TTL safe to keep: a lifecycle mutation drops the verdicts of the checkouts it can dirty, a
workspace card drops EVERY member repository (not just the singular `worktree`), and an unattributable
mutation drops everything — because a missing verdict keeps a blocker blocking while a stale "empty" can
release live work.

The scheduler case is the one with teeth: it fails if the wiring is missing, because then the handler is
the only thing that would have invalidated and the cached verdict answers with no git call at all.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { TaskStore, Settings } from "@fusion/core";
import { Scheduler } from "../scheduler.js";
import {
  checkoutEmptinessProverFor,
  invalidateEmptinessProofsForPath,
  invalidateEmptinessProofsForTask,
  resetCheckoutEmptinessProversForTesting,
  type CheckoutEmptinessExec,
} from "../worktree/checkout-emptiness.js";
import { removeWorktree, RemovalReason } from "../worktree/worktree-backend.js";
import { flushAsyncHandlers } from "./_flush-async-handlers.js";

const ROOT = "/test/project";

function makeExec() {
  const calls: string[] = [];
  const exec: CheckoutEmptinessExec = async (command, options) => {
    calls.push(`${command}@@${options.cwd}`);
    return { stdout: "" };
  };
  return { calls, exec };
}

function proverWith(exec: CheckoutEmptinessExec) {
  return checkoutEmptinessProverFor(ROOT, {
    execImpl: exec,
    integrationBranch: "main",
    settings: {},
  });
}

const singularTask = {
  id: "RUFU-1",
  worktree: "/wt/rufu-1",
  branch: "fusion/RUFU-1",
  baseCommitSha: null,
};

const workspaceTask = {
  id: "RUFU-2",
  worktree: null,
  branch: "fusion/RUFU-2",
  baseCommitSha: null,
  workspaceWorktrees: {
    "apps/api": { worktreePath: "/wt/rufu-2/apps-api", branch: "fusion/RUFU-2" },
    "packages/core": { worktreePath: "/wt/rufu-2/packages-core", branch: "fusion/RUFU-2" },
  },
};

afterEach(() => {
  resetCheckoutEmptinessProversForTesting();
});

describe("invalidateEmptinessProofsForTask", () => {
  it("drops a singular checkout so the next proof re-runs git instead of serving a stale verdict", async () => {
    const { calls, exec } = makeExec();
    const prover = proverWith(exec);

    await prover.proveTask(singularTask);
    const afterFirst = calls.length;
    expect(afterFirst).toBeGreaterThan(0);

    await prover.proveTask(singularTask);
    expect(calls.length).toBe(afterFirst); // served from cache

    invalidateEmptinessProofsForTask(ROOT, singularTask);
    await prover.proveTask(singularTask);
    expect(calls.length).toBeGreaterThan(afterFirst);
  });

  it("drops every workspace member repository, not only the singular worktree", async () => {
    const { calls, exec } = makeExec();
    const prover = proverWith(exec);

    await prover.proveTask(workspaceTask);
    const afterFirst = calls.length;
    const touchedPaths = new Set(calls.map((c) => c.split("@@")[1]));
    expect(touchedPaths).toEqual(new Set(["/wt/rufu-2/apps-api", "/wt/rufu-2/packages-core"]));

    invalidateEmptinessProofsForTask(ROOT, workspaceTask);
    await prover.proveTask(workspaceTask);
    const reProved = new Set(calls.slice(afterFirst).map((c) => c.split("@@")[1]));
    expect(reProved).toEqual(new Set(["/wt/rufu-2/apps-api", "/wt/rufu-2/packages-core"]));
  });

  it("leaves another task's verdicts standing when the mutated task names a path", async () => {
    const { calls, exec } = makeExec();
    const prover = proverWith(exec);
    const other = { ...singularTask, id: "RUFU-9", worktree: "/wt/rufu-9" };

    await prover.proveTasks([singularTask, other]);
    const afterFirst = calls.length;

    invalidateEmptinessProofsForTask(ROOT, singularTask);
    await prover.proveTasks([singularTask, other]);
    const reProvedPaths = new Set(calls.slice(afterFirst).map((c) => c.split("@@")[1]));
    expect(reProvedPaths).toEqual(new Set(["/wt/rufu-1"]));
  });

  it("invalidates everything for a mutation that names no checkout, so nothing stale survives", async () => {
    const { calls, exec } = makeExec();
    const prover = proverWith(exec);
    const other = { ...singularTask, id: "RUFU-9", worktree: "/wt/rufu-9" };

    await prover.proveTasks([singularTask, other]);
    const afterFirst = calls.length;

    invalidateEmptinessProofsForTask(ROOT, { id: "RUFU-UNATTRIBUTED", worktree: null });
    await prover.proveTasks([singularTask, other]);
    const reProvedPaths = new Set(calls.slice(afterFirst).map((c) => c.split("@@")[1]));
    expect([...reProvedPaths].sort()).toEqual(["/wt/rufu-1", "/wt/rufu-9"]);
  });
});

describe("scheduler wiring", () => {
  function createStore(tasks: Record<string, unknown>[]) {
    const listeners = new Map<string, ((payload: unknown) => void)[]>();
    const store = {
      on: vi.fn((event: string, listener: (payload: unknown) => void) => {
        const existing = listeners.get(event) ?? [];
        existing.push(listener);
        listeners.set(event, existing);
      }),
      off: vi.fn(),
      getRootDir: vi.fn().mockReturnValue(ROOT),
      getSettings: vi.fn().mockResolvedValue({ globalPause: false, enginePaused: false }),
      listTasks: vi.fn(async () => tasks),
      getTask: vi.fn(async (id: string) => tasks.find((t) => t.id === id) ?? null),
      updateTask: vi.fn().mockResolvedValue(undefined),
      logEntry: vi.fn().mockResolvedValue(undefined),
    } as unknown as TaskStore;
    return {
      store,
      emit: async (event: string, payload: unknown) => {
        for (const listener of listeners.get(event) ?? []) await listener(payload);
      },
    };
  }

  const movedTask = {
    ...singularTask,
    column: "in-progress",
    status: null,
    deletedAt: null,
    dependencies: [],
  };

  it("drops the moved card's proof, so the next scheduling pass re-proves it", async () => {
    const { calls, exec } = makeExec();
    const prover = proverWith(exec);
    await prover.proveTask(singularTask);
    const afterFirst = calls.length;

    const { store, emit } = createStore([movedTask]);
    const scheduler = new Scheduler(store, {} as never);
    vi.spyOn(scheduler, "schedule").mockResolvedValue(undefined);
    (scheduler as unknown as { running: boolean }).running = true;
    /*
    FNXC:EmptinessPathInvalidation 2026-12-11-15:00 (RUFU-487 step 1):
    "Fires exactly once per event" — the move handler must attribute the mutation to exactly the
    checkouts it can dirty, one invalidation per path, not one per listener registration.
    */
    const invalidateSpy = vi.spyOn(prover, "invalidatePath");

    await emit("task:moved", {
      task: movedTask,
      from: "in-progress",
      to: "in-review",
      source: "engine",
      lanes: {},
    });
    await flushAsyncHandlers();
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith("/wt/rufu-1");

    await prover.proveTask(singularTask);
    expect(calls.length).toBeGreaterThan(afterFirst);
    vi.restoreAllMocks();
  });

  it("drops the proof of a deleted card's checkout too", async () => {
    const { calls, exec } = makeExec();
    const prover = proverWith(exec);
    await prover.proveTask(singularTask);
    const afterFirst = calls.length;

    const { store, emit } = createStore([movedTask]);
    const scheduler = new Scheduler(store, {} as never);
    vi.spyOn(scheduler, "schedule").mockResolvedValue(undefined);
    (scheduler as unknown as { running: boolean }).running = true;
    // FNXC:EmptinessPathInvalidation 2026-12-11-15:00 (RUFU-487 step 1): exactly once per delete event.
    const invalidateSpy = vi.spyOn(prover, "invalidatePath");

    await emit("task:deleted", movedTask);
    await flushAsyncHandlers();
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith("/wt/rufu-1");

    await prover.proveTask(singularTask);
    expect(calls.length).toBeGreaterThan(afterFirst);
    vi.restoreAllMocks();
  });
});

/*
FNXC:EmptinessPathInvalidation 2026-12-11-15:00 (RUFU-487 step 1):
The checkout-destroying surfaces. A removed worktree must never answer from a cached `empty`, because
the deterministic checkout path is reacquired at the same cache key. The removeWorktree case drives the
REAL backend chokepoint over a real git fixture: prove, confirm the cache hit, remove, prove again and
require git to run — the wiring, not just the helper contract.
*/
describe("checkout-destroying surfaces", () => {
  it("invalidateEmptinessProofsForPath drops the path's proof so the next ask re-proves", async () => {
    const { calls, exec } = makeExec();
    const prover = proverWith(exec);

    await prover.proveTask(singularTask);
    const afterFirst = calls.length;
    await prover.proveTask(singularTask);
    expect(calls.length).toBe(afterFirst); // served from cache

    invalidateEmptinessProofsForPath(ROOT, singularTask.worktree as string);
    await prover.proveTask(singularTask);
    expect(calls.length).toBeGreaterThan(afterFirst);
  });

  it("invalidateEmptinessProofsForPath never touches a prover for an unseen root", async () => {
    const { exec } = makeExec();
    const prover = proverWith(exec);
    const spy = vi.spyOn(prover, "invalidatePath");

    invalidateEmptinessProofsForPath("/test/project-that-never-existed", "/wt/rufu-1");
    invalidateEmptinessProofsForPath(ROOT, "   ");
    expect(spy).not.toHaveBeenCalled();
  });

  it("removeWorktree invalidates the removed path, so the next proof ask re-runs git", async () => {
    const execFileAsync = promisify(execFile);
    const tmpRoot = await mkdtemp(join(tmpdir(), "rufu-487-wt-"));
    const git = async (...args: string[]) => {
      await execFileAsync("git", args, { cwd: tmpRoot });
    };
    try {
      await git("init", "-b", "main", ".");
      await git("config", "user.email", "test@fusion.local");
      await git("config", "user.name", "Fusion Test");
      await writeFile(join(tmpRoot, "seed.txt"), "seed\n", "utf-8");
      await git("add", "seed.txt");
      await git("commit", "-m", "seed");
      const worktreePath = join(tmpRoot, "wt");
      await git("worktree", "add", "-b", "fusion/RUFU-1", worktreePath, "main");

      // The injected runner answers the prover's two commands: a clean tree and zero commits ahead,
      // so the first proof caches `empty`. The trusted-chain resolution runs real git in tmpRoot.
      const calls: string[] = [];
      const exec: CheckoutEmptinessExec = async (command, options) => {
        calls.push(`${command}@@${options.cwd}`);
        if (command.includes("rev-list --count")) return { stdout: "0\n" };
        return { stdout: "" };
      };
      const prover = checkoutEmptinessProverFor(tmpRoot, { execImpl: exec, integrationBranch: "main" });
      // The task must name the FIXTURE's checkout path: the cache key embeds the path, and the
      // removal invalidates exactly that path.
      const fixtureTask = { ...singularTask, worktree: worktreePath };

      const first = await prover.proveTask(fixtureTask);
      expect(first.get("")).toBe("empty");
      const afterFirst = calls.length;
      expect(afterFirst).toBeGreaterThan(0);

      await prover.proveTask(fixtureTask);
      expect(calls.length).toBe(afterFirst); // served from cache

      const outcome = await removeWorktree({
        rootDir: tmpRoot,
        worktreePath,
        settings: {} as Settings,
        taskId: "RUFU-1",
        reason: RemovalReason.ExecutorDispose,
      });
      expect(outcome.removed).toBe(true);
      expect(existsSync(worktreePath)).toBe(false);

      // The decisive assertion: the removal invalidated the path, so the next ask re-proves.
      await prover.proveTask(fixtureTask);
      expect(calls.length).toBeGreaterThan(afterFirst);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
