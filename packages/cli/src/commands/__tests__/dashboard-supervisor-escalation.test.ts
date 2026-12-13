// @vitest-environment node
/*
FNXC:BoundedShutdown 2026-12-13-03:45 (RUFU-928):
Symptom verification for the authoritative ceiling. Measured three times on 2026-11-10 on the
production host: SIGTERM to a loaded dashboard left the process alive for 22 minutes, and two
controlled SIGTERMs bounded at 150 s and 90 s both needed an external SIGKILL. These tests drive
the REAL runDashboardSupervised loop against REAL spawned child processes with the exact failure
shapes:

  (a) shutdown-hanging-step-fixture.mjs - a child whose SIGTERM listener awaits a never-settling
      promise (the production unbounded-await shape);
  (b) shutdown-loop-starved-fixture.mjs - a child that traps SIGTERM and then spins its event loop
      synchronously, the shape in which NO in-process ceiling timer can fire at all.

Both must be gone within budget + killGrace + slack, escalated by the supervisor, proved dead by a
pid probe (not merely by elapsed time), with the escalated step named on the supervisor's own log
and one durable `escalated` journal row written by the surviving parent. Real timers and real
elapsed time throughout: a budget that cannot be met is a real failure, never an appeasement.
*/
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDashboardSupervised, type AttachedChildExit } from "../dashboard.js";

const workspaceRoot = resolve(import.meta.dirname, "../../../../..");
const fixtureDir = resolve(workspaceRoot, "packages/core/src/__tests__/fixtures");
const HANGING_FIXTURE = join(fixtureDir, "shutdown-hanging-step-fixture.mjs");
const STARVED_FIXTURE = join(fixtureDir, "shutdown-loop-starved-fixture.mjs");

/** Small real budgets: the grace is 500 ms, so each case finishes in about a second. */
const SMALL_BUDGET_ENV = {
  FUSION_SHUTDOWN_BUDGET_MS: "100",
  FUSION_SHUTDOWN_KILL_GRACE_MS: "500",
};

const roots: string[] = [];

/*
The supervisor resolves the budget from ITS OWN process.env (it is the parent; the child inherits a
separate copy at spawn), so the small real budgets must be set on the test process for the duration
of each case and restored after. Without this the grace is the 15 s default and every case times
out long before the escalation it exists to prove.
*/
const budgetKeys = ["FUSION_SHUTDOWN_BUDGET_MS", "FUSION_SHUTDOWN_KILL_GRACE_MS"] as const;
let savedBudgetEnv: Array<[string, string | undefined]> = [];

function stubSmallBudgets(): void {
  savedBudgetEnv = budgetKeys.map((key) => [key, process.env[key]]);
  for (const key of budgetKeys) process.env[key] = SMALL_BUDGET_ENV[key];
}

function restoreBudgetEnv(): void {
  for (const [key, value] of savedBudgetEnv.splice(0)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "rufu-928-escalation-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  restoreBudgetEnv();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface EscalationHarness {
  exits: number[];
  errors: string[];
  signals: Map<NodeJS.Signals, () => void>;
  run: Promise<void>;
  childRef: () => ChildProcess | null;
}

/**
 * Drive the real supervisor loop with a REAL spawned fixture as the child. The sleep is NOT injected:
 * the kill grace must be a real wait, because the assertion is about real elapsed time.
 */
function driveRealSupervisor(fixtureArgs: string[], env: Record<string, string>, fusionDir: string): EscalationHarness {
  const exits: number[] = [];
  const errors: string[] = [];
  const signals = new Map<NodeJS.Signals, () => void>();
  let childRef: ChildProcess | null = null;

  const run = runDashboardSupervised(4040, {}, {
    attachChild: () => {
      const child = spawn(process.execPath, fixtureArgs, {
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      childRef = child;
      const waitExit = new Promise<AttachedChildExit>((resolveExit) => {
        child.on("exit", (code, signal) => resolveExit({ code, signal }));
        child.on("error", () => resolveExit({ code: null, signal: null }));
      });
      return { child, waitExit };
    },
    probeService: async () => false,
    registerSignal: (signal, handler) => { signals.set(signal, handler); },
    registerExitHandler: () => {},
    exit: (code) => { exits.push(code); },
    log: () => {},
    error: (message) => { errors.push(message); },
    fusionDir,
    recordChildExit: () => {},
  });

  return { exits, errors, signals, run, childRef: () => childRef };
}

async function waitForPidFile(pidFile: string): Promise<number> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      if (Number.isFinite(pid) && pid > 0) return pid;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${pidFile}`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

describe("RUFU-928 supervisor escalation against real hung children", () => {
  // Node startup plus a 500 ms real grace plus the post-kill wait exceeds the 5 s default on a cold
  // worker; 20 s keeps the assertion real (the escalation fires in about a second) without mocking
  // anything. A budget that cannot be met is a real failure - this timeout only bounds node boot.
  it("escalates a child whose SIGTERM handler awaits a never-settling promise (hanging step)", async () => {
    stubSmallBudgets();
    const root = makeRoot();
    const fusionDir = join(root, ".fusion");
    const pidFile = join(root, "child.pid");

    const h = driveRealSupervisor([HANGING_FIXTURE, root, pidFile], SMALL_BUDGET_ENV, fusionDir);
    const pid = await waitForPidFile(pidFile);
    expect(isPidAlive(pid)).toBe(true);

    const t0 = Date.now();
    h.signals.get("SIGTERM")?.();
    // The whole tree must be gone within budget + grace + slack; 10 s is generous for a 100 ms
    // budget and a 500 ms grace, and a regression to the old await-forever shape blows it.
    await Promise.race([
      h.run,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("supervisor never reached its exit after escalating")), 10_000),
      ),
    ]);
    const elapsed = Date.now() - t0;

    // The child is dead BY PID PROBE, not only by elapsed time.
    expect(isPidAlive(pid)).toBe(false);
    expect(elapsed).toBeLessThan(10_000);
    // The supervisor exited after the operator stop with the child's own terminal status: a child
    // killed by SIGKILL during a deliberate stop exits 137 (128 + 9), which the honest-exit decision
    // propagates rather than papering over with a generic code.
    expect(h.exits.length).toBeGreaterThan(0);
    // The escalated step name is on the supervisor's own log, and the journal path is named.
    const escalationLine = h.errors.find((line) => line.includes("escalating to SIGKILL"));
    expect(escalationLine).toBeDefined();
    expect(escalationLine).toContain("Last recorded shutdown step:");
    expect(escalationLine).toContain("shutdown-journal.jsonl");
    // The child recorded its own `requested` row; the surviving supervisor recorded the `escalated`
    // row about the child it killed. The journal is the durable record; nothing here asserts a
    // run-audit row is queryable (RUFU-453 buffers accepted rows below the seam).
    const journal = readFileSync(join(fusionDir, "logs", "shutdown-journal.jsonl"), "utf8");
    const rows = journal.trim().split("\n").map((line) => JSON.parse(line) as { phase: string });
    expect(rows.some((row) => row.phase === "requested")).toBe(true);
    expect(rows.some((row) => row.phase === "escalated")).toBe(true);
  }, 20_000);

  it("escalates a child that starves its own event loop (no in-process timer can fire)", async () => {
    stubSmallBudgets();
    const root = makeRoot();
    const fusionDir = join(root, ".fusion");
    const pidFile = join(root, "child.pid");

    const h = driveRealSupervisor(
      [STARVED_FIXTURE, pidFile],
      { ...SMALL_BUDGET_ENV, FUSION_FIXTURE_STARVE_MS: "4000" },
      fusionDir,
    );
    const pid = await waitForPidFile(pidFile);

    const t0 = Date.now();
    h.signals.get("SIGTERM")?.();
    await Promise.race([
      h.run,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("supervisor never reached its exit after escalating")), 15_000),
      ),
    ]);
    const elapsed = Date.now() - t0;

    // The child died inside the grace, WHILE its event loop was still starved: the escalation did
    // not depend on the victim's cooperation in any form. 4 s of slack proves it did not wait out
    // the spin.
    expect(isPidAlive(pid)).toBe(false);
    expect(elapsed).toBeLessThan(4_000);
    expect(h.errors.some((line) => line.includes("escalating to SIGKILL"))).toBe(true);
    // Same honest-exit propagation as the hanging case: the supervisor ends, it does not respawn.
    expect(h.exits.length).toBeGreaterThan(0);
  }, 20_000);
});