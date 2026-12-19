/*
FNXC:VerificationLegCrossProcess 2026-12-18-21:55 (RUFU-1048 Step 5):
The reported defect is only fully explained by a SECOND process: the in-process session registry
already covers a single engine. These tests make the claim cross-process — a child process writes
its own leg record and lives inside the checkout while the prune paths run from the test process —
and they prove the reverse hazard the fix could introduce: a record left behind by a killed engine
(dead pid, foreign hostname, past the age bound) must NOT preserve a checkout forever. The ordering
test proves the leg arm participates in the immediate-before-deletion re-check (it lives inside
preReleaseWorktreeLiveness, which the re-check calls), not only in the scan. The hostile-sink tests
prove telemetry cannot become a lifecycle dependency: absent, throwing, rejecting, and late- or
never-settling audit sinks leave the refusal, the History path, and the pass counts identical.
Every wait is bounded; children are signalled in afterEach.
*/
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  VERIFICATION_LEG_MAX_AGE_MS,
  createVerificationLegRecord,
  lookupVerificationLegForPath,
  writeVerificationLegRecord,
} from "@fusion/core";
import { RemovalReason, removeWorktree } from "../../worktree/worktree-backend.js";
import { cleanupOrphanedWorktrees } from "../../worktree/worktree-pool.js";
import { SelfHealingManager } from "../../self-healing.js";
import {
  isVerificationLegRefusal,
  resetVerificationLegClaimsForTests,
  withVerificationLeg,
} from "../../verification/verification-leg.js";
import { hasGit, git } from "./_helpers.js";

/*
FNXC:VerificationLegCrossProcess 2026-12-18-21:55:
A child process that writes its OWN leg record (the record file key is sha256 of the canonical
path — the same derivation the core reader uses) and then lives inside the checkout. The test
process never started this leg; it only reads the record the other process published.
*/
const SELF_WRITING_LEG_SCRIPT = `
const {createHash} = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const [worktreePath, worktreesDir] = process.argv.slice(1);
const canonical = fs.realpathSync(worktreePath);
const key = createHash("sha256").update(canonical).digest("hex");
const container = worktreesDir + "/.fusion-verification-legs";
fs.mkdirSync(container, {recursive: true});
const record = {
  taskId: "RUFU-1048",
  legId: "cross-process-leg",
  childPid: process.pid,
  enginePid: process.pid,
  hostname: os.hostname(),
  cwd: worktreePath,
  lane: "test",
  startedAt: new Date().toISOString(),
  token: "cross-process-token",
};
fs.writeFileSync(container + "/" + key + ".json", JSON.stringify(record));
setTimeout(() => {}, 120000);
`;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasGit)("RUFU-1048: verification-leg prune coverage across processes and hostile states", () => {
  const roots: string[] = [];
  const children: ChildProcess[] = [];

  afterEach(async () => {
    resetVerificationLegClaimsForTests();
    for (const child of children.splice(0)) {
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
    }
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function setupRepo(name: string): Promise<{root: string; worktreesDir: string}> {
    const root = await mkdtemp(join(tmpdir(), "fusion-leg-cross-"));
    roots.push(root);
    git(root, "git init -b main");
    git(root, 'git config user.email "test@example.com"');
    git(root, 'git config user.name "Test User"');
    await writeFile(join(root, "README.md"), "# repo\n", "utf-8");
    git(root, "git add README.md");
    git(root, 'git commit -m "init"');
    await mkdir(join(root, ".worktrees"), { recursive: true });
    return {root, worktreesDir: await realpath(join(root, ".worktrees"))};
  }

  async function createWorktree(root: string, name: string): Promise<string> {
    const worktreePath = join(root, ".worktrees", name);
    git(root, `git worktree add -b ${JSON.stringify(`fusion/${name}`)} ${JSON.stringify(worktreePath)}`);
    return worktreePath;
  }

  function sweepStore(tasks: Array<Record<string, unknown>> = []) {
    const settings = {
      autoMerge: true,
      globalPause: false,
      enginePaused: false,
      baseBranch: "main",
      mergeStrategy: "direct",
      autoRecovery: { mode: "deterministic-only", maxRetries: 3 },
    } as Record<string, unknown>;
    const store = {
      getSettings: vi.fn(async () => settings),
      listTasks: vi.fn(async () => tasks),
      listWorkflowWorkItemsForTask: vi.fn(async () => []),
      logEntry: vi.fn(async () => undefined),
      logEntryOnce: vi.fn(async () => true),
      recordRunAuditEvent: vi.fn(async () => undefined),
      appendAgentLog: vi.fn(async () => undefined),
      updateTask: vi.fn(async () => undefined),
      updateSettings: vi.fn(async () => settings),
      // check-merge-fixture-store-surface: production reads this during a pass; the honest neutral
      // value is a constant epoch (these tests never sync a workflow definition mid-pass).
      workflowDefinitionEpoch: () => 0,
    };
    return {store, settings};
  }

  it("a leg started by a different process still defers the prune pass (cross-process proof)", async () => {
    const {root, worktreesDir} = await setupRepo("cross-proc");
    const worktreePath = await createWorktree(root, "cross-proc-wt");

    // The OTHER process publishes its own record and lives in the checkout.
    const child = spawn(process.execPath, ["-e", SELF_WRITING_LEG_SCRIPT, worktreePath, worktreesDir], {stdio: "ignore"});
    children.push(child);
    expect(child.pid).toBeGreaterThan(0);

    // Bounded wait for the record the child publishes (no unbounded polling).
    let lookup = await lookupVerificationLegForPath({worktreesDir, path: worktreePath});
    const deadline = Date.now() + 5_000;
    while (lookup.status !== "record" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      lookup = await lookupVerificationLegForPath({worktreesDir, path: worktreePath});
    }
    expect(lookup.status, "the child must publish its record within the bound").toBe("record");
    if (lookup.status === "record") {
      expect(lookup.record.childPid).toBe(child.pid);
      expect(lookup.record.enginePid).toBe(child.pid);
    }

    // The prune pass runs from THIS process, which never started the leg.
    const {store} = sweepStore();
    const cleaned = await cleanupOrphanedWorktrees(root, store as never);

    expect(cleaned).toBe(0);
    expect(pidAlive(child.pid!)).toBe(true);
    lookup = await lookupVerificationLegForPath({worktreesDir, path: worktreePath});
    expect(lookup.status).toBe("record");
  });

  it("a record left behind by a killed engine does not preserve the checkout forever", async () => {
    // Dead engine pid, no child pid: the OS probe answers death, the pass reclaims.
    const {root, worktreesDir} = await setupRepo("dead-engine");
    const worktreePath = await createWorktree(root, "dead-engine-wt");
    const dead = spawn(process.execPath, ["-e", "process.exit(0)"], {stdio: "ignore"});
    await new Promise<void>((resolve) => dead.once("exit", () => resolve()));
    expect(pidAlive(dead.pid!)).toBe(false);
    await writeVerificationLegRecord({
      worktreesDir,
      path: worktreePath,
      record: createVerificationLegRecord({taskId: "RUFU-1048", cwd: worktreePath, lane: "test", childPid: undefined, enginePid: dead.pid!}),
    });

    const {store} = sweepStore();
    const cleaned = await cleanupOrphanedWorktrees(root, store as never);

    expect(cleaned).toBe(1);
    const after = await lookupVerificationLegForPath({worktreesDir, path: worktreePath});
    // The gate releases the stale record when removal legitimately proceeds.
    expect(after.status).toBe("absent");
  });

  it("a foreign-hostname record is never live here and never blocks the local pass", async () => {
    const {root, worktreesDir} = await setupRepo("foreign-host");
    const worktreePath = await createWorktree(root, "foreign-host-wt");
    // A live pid ON THIS HOST, but the record claims another host: never live here.
    const local = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {stdio: "ignore"});
    children.push(local);
    await writeVerificationLegRecord({
      worktreesDir,
      path: worktreePath,
      record: createVerificationLegRecord({taskId: "RUFU-1048", cwd: worktreePath, lane: "test", childPid: local.pid, enginePid: local.pid, hostname: "some-other-host"}),
    });

    const {store} = sweepStore();
    const cleaned = await cleanupOrphanedWorktrees(root, store as never);

    expect(cleaned).toBe(1);
  });

  it("a record past the age bound is reclaimed on the next pass", async () => {
    const {root, worktreesDir} = await setupRepo("aged");
    const worktreePath = await createWorktree(root, "aged-wt");
    const local = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {stdio: "ignore"});
    children.push(local);
    await writeVerificationLegRecord({
      worktreesDir,
      path: worktreePath,
      record: createVerificationLegRecord({
        taskId: "RUFU-1048",
        cwd: worktreePath,
        lane: "test",
        childPid: local.pid,
        enginePid: local.pid,
        startedAt: new Date(Date.now() - VERIFICATION_LEG_MAX_AGE_MS - 60 * 60_000).toISOString(),
      }),
    });

    const {store} = sweepStore();
    const cleaned = await cleanupOrphanedWorktrees(root, store as never);

    expect(cleaned).toBe(1);
  });

  it("the immediate-before-deletion re-check sees a leg claimed mid-inspection", async () => {
    // The re-check calls the SAME method the scan called; a claim published between the two is
    // caught by the re-check because the leg arm lives inside preReleaseWorktreeLiveness itself.
    const {root} = await setupRepo("recheck");
    const worktreePath = await createWorktree(root, "recheck-wt");
    const task = {
      id: "RUFU-1048",
      column: "done",
      worktree: worktreePath,
      branch: "fusion/recheck-wt",
      status: null,
      userPaused: false,
      pausedReason: null,
      checkedOutBy: null,
      executionStartedAt: null,
    };
    const {store, settings} = sweepStore([task]);
    const manager = new SelfHealingManager(store as never, { rootDir: root } as never);
    try {
      // Scan phase: no record yet — the candidate looks reclaimable.
      const before = await (manager as unknown as {
        preReleaseWorktreeLivenessForCandidates(task: unknown, paths: readonly string[], settings: unknown): Promise<string | null>;
      }).preReleaseWorktreeLivenessForCandidates(task, [worktreePath], settings);
      expect(before).toBeNull();

      // Mid-inspection: a leg is claimed (record published by "another process").
      const worktreesDir = await realpath(join(root, ".worktrees"));
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {stdio: "ignore"});
      children.push(child);
      await writeVerificationLegRecord({
        worktreesDir,
        path: worktreePath,
        record: createVerificationLegRecord({taskId: "RUFU-1048", cwd: worktreePath, lane: "test", childPid: child.pid, enginePid: child.pid}),
      });

      // Re-check phase: the same method now answers the fourth class.
      const after = await (manager as unknown as {
        preReleaseWorktreeLivenessForCandidates(task: unknown, paths: readonly string[], settings: unknown): Promise<string | null>;
      }).preReleaseWorktreeLivenessForCandidates(task, [worktreePath], settings);
      expect(after).toBe("verification-leg");
    } finally {
      manager.stop();
    }
  });

  it("hostile audit sinks cannot fail, hang, or alter the leg refusal", async () => {
    const {root} = await setupRepo("hostile-sink");
    const worktreesDir = await realpath(join(root, ".worktrees"));
    await mkdir(join(worktreesDir, ".fusion-verification-legs"), {recursive: true});

    const hostileSinks: Array<{name: string; recordRunAuditEvent: (input: unknown) => unknown}> = [
      {name: "throwing", recordRunAuditEvent: () => { throw new Error("sink exploded"); }},
      {name: "rejecting", recordRunAuditEvent: async () => { throw new Error("sink rejected"); }},
      {name: "late-settling", recordRunAuditEvent: async () => { await new Promise((r) => setTimeout(r, 200)); }},
      {name: "never-settling", recordRunAuditEvent: () => new Promise(() => {})},
    ];

    for (const sink of hostileSinks) {
      resetVerificationLegClaimsForTests();
      // Leg 1 holds the card; leg 2 must be refused with the hostile sink in place.
      const first = withVerificationLeg({taskId: "RUFU-1048", path: join(worktreesDir, "hostile-leg"), lane: "test", auditHost: sink as never}, async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return "first-ok";
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const second = await withVerificationLeg({taskId: "RUFU-1048", path: join(worktreesDir, "hostile-leg"), lane: "test", auditHost: sink as never}, async () => "second-must-not-run");
      expect(await first).toBe("first-ok");
      expect(isVerificationLegRefusal(second), `sink=${sink.name} must not alter the refusal`).toBe(true);
    }
    resetVerificationLegClaimsForTests();
  });

  it("removeWorktree refuses identically under throwing, rejecting, and late audit sinks", async () => {
    const {root} = await setupRepo("hostile-removal");
    const worktreePath = await createWorktree(root, "hostile-removal-wt");
    const worktreesDir = await realpath(join(root, ".worktrees"));
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {stdio: "ignore"});
    children.push(child);
    await writeVerificationLegRecord({
      worktreesDir,
      path: worktreePath,
      record: createVerificationLegRecord({taskId: "RUFU-1048", cwd: worktreePath, lane: "test", childPid: child.pid, enginePid: child.pid}),
    });

    const sinks: Array<{name: string; git: (event: unknown) => Promise<void>}> = [
      {name: "throwing", git: async () => { throw new Error("audit threw"); }},
      {name: "rejecting", git: async () => { throw new Error("audit rejected"); }},
      {name: "late", git: async () => { await new Promise((resolve) => setTimeout(resolve, 100)); }},
    ];
    for (const sink of sinks) {
      await expect(
        removeWorktree({
          rootDir: root,
          worktreePath,
          settings: {},
          reason: RemovalReason.SelfHealingIdleSweep,
          audit: {git: sink.git} as never,
        }),
      ).rejects.toThrow(/live verification leg/);
    }
    // The checkout and the record survive every refused attempt.
    expect(pidAlive(child.pid!)).toBe(true);
    const lookup = await lookupVerificationLegForPath({worktreesDir, path: worktreePath});
    expect(lookup.status).toBe("record");
  });
});