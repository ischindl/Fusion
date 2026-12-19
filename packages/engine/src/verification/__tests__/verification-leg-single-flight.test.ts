/*
FNXC:VerificationLeg 2026-12-18-19:44:
RUFU-1048 Repro A — the canonical automated statement of the reported defect: "merge verification
dispatched more than one leg concurrently for a single card". Measured on a Stash board card by
agent-cef4c84b (artifact 57685db6-0496-4534-89f3-9cdbcf3f97a2 on STAS-448); the pre-fix engine
admitted two overlapping legs of one card because the process-wide slot counts slots, never cards.

The proof the operator asked for: two tracked runs of the same card with DISTINCT, RECORDED child
pids (the sequential test/build pair still runs) and a refusal for the overlapping attempt whose
spawn callback provably never ran. Every leg here spawns a REAL short-lived child through the real
verification-utils seam and the real native sandbox backend.
*/
import {afterAll, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {mkdtempSync, mkdirSync, rmSync} from "node:fs";
import {writeFile} from "node:fs/promises";
import {tmpdir, hostname} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import type {TaskStore} from "@fusion/core";
import {VERIFICATION_LEG_DIRNAME, canonicalizeVerificationLegPath} from "@fusion/core";
import {runVerificationCommand} from "../../execution/verification-utils.js";
import {NativeSandboxBackend} from "../../sandbox/native.js";
import type {SandboxBackend, SandboxRunStreamingOptions, SandboxStreamingResult} from "../../sandbox/types.js";
import {setMaxConcurrentVerifications, resetVerificationLimitRegistryForTests} from "../../concurrency/verification-concurrency.js";
import {resetVerificationLegClaimsForTests} from "../verification-leg.js";
import {resetVerificationResourceProbeForTests} from "../../execution/verification-resource-bound.js";

const tempRoots: string[] = [];

function makeTempWorktree(name: string): {worktreesDir: string; worktreePath: string} {
  const root = mkdtempSync(join(tmpdir(), "rufu-1048-single-flight-"));
  tempRoots.push(root);
  const worktreesDir = join(root, ".worktrees");
  const worktreePath = join(worktreesDir, name);
  mkdirSync(worktreePath, {recursive: true});
  return {worktreesDir, worktreePath};
}

async function seedRecord(worktreesDir: string, worktreePath: string, record: unknown): Promise<void> {
  const canonical = canonicalizeVerificationLegPath(worktreePath);
  const key = createHash("sha256").update(canonical).digest("hex");
  const container = join(worktreesDir, VERIFICATION_LEG_DIRNAME);
  mkdirSync(container, {recursive: true});
  await writeFile(join(container, `${key}.json`), typeof record === "string" ? record : JSON.stringify(record));
}

function makeStore(overrides: Partial<Record<string, unknown>> = {}): TaskStore {
  return {
    getSettings: vi.fn(async () => ({})),
    logEntry: vi.fn(async () => {}),
    appendAgentLog: vi.fn(async () => {}),
    recordRunAuditEvent: vi.fn(async () => {}),
    ...overrides,
  } as unknown as TaskStore;
}

/** A real short-lived child command (~250 ms) through the shell. */
const SHORT_COMMAND = "node -e \"setTimeout(() => {}, 250)\"";
/** A longer-lived child (~600 ms) for the overlap window. */
const LONG_COMMAND = "node -e \"setTimeout(() => {}, 600)\"";

/**
 * Wraps the real native backend so every onSpawn hook the claim passes is observed (the pid the
 * record gains) AND every runStreaming call is counted (the spawn callback that must never run for
 * a refused leg). Delegation stays byte-identical: the real child still spawns.
 */
function makeCapturingBackend(): {backend: SandboxBackend; pids: number[]; runStreamingCalls: number} {
  const native = new NativeSandboxBackend();
  const pids: number[] = [];
  let runStreamingCalls = 0;
  const backend: SandboxBackend = {
    capabilities: () => native.capabilities(),
    prepare: () => native.prepare({allowNetwork: true}),
    run: (command, options) => native.run(command, options),
    runStreaming: (command: string, options: SandboxRunStreamingOptions): Promise<SandboxStreamingResult> => {
      runStreamingCalls += 1;
      const original = options.onSpawn;
      return native.runStreaming(command, {
        ...options,
        onSpawn: (pid: number) => {
          pids.push(pid);
          original?.(pid);
        },
      });
    },
    dispose: () => native.dispose(),
  };
  return {backend, pids, get runStreamingCalls() { return runStreamingCalls; }};
}

function makeLogger() {
  return {log: vi.fn(), error: vi.fn(), warn: vi.fn()};
}

beforeEach(() => {
  resetVerificationLegClaimsForTests();
  resetVerificationResourceProbeForTests();
  resetVerificationLimitRegistryForTests();
  // Repro A's stated condition: the process-wide cap allows two concurrent legs.
  setMaxConcurrentVerifications(2);
});

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop()!;
    try { rmSync(root, {recursive: true, force: true}); } catch { /* best effort */ }
  }
});

afterAll(() => {
  resetVerificationLimitRegistryForTests();
});

describe("Repro A — one card, one live verification leg", () => {
  it("(a) two sequential legs of one card both run and record two DISTINCT child pids", async () => {
    const {worktreePath} = makeTempWorktree("card-a");
    const store = makeStore();
    const {backend, pids} = makeCapturingBackend();

    const first = await runVerificationCommand(store, worktreePath, "RUFU-1048", SHORT_COMMAND, "test", undefined, makeLogger(), "executor", undefined, undefined, backend);
    expect(first.success).toBe(true);
    expect(first.legRefusal).toBeUndefined();

    const second = await runVerificationCommand(store, worktreePath, "RUFU-1048", SHORT_COMMAND, "build", undefined, makeLogger(), "executor", undefined, undefined, backend);
    expect(second.success).toBe(true);
    expect(second.legRefusal).toBeUndefined();

    // Two tracked runs, two distinct recorded pids — guards against a "one leg per card EVER" bug.
    expect(pids).toHaveLength(2);
    expect(pids[0]).not.toBe(pids[1]);
  });

  it("(b) an OVERLAPPING second leg of the same card is refused and its spawn never ran", async () => {
    const {worktreePath} = makeTempWorktree("card-a");
    const store = makeStore();
    const auditRows: Array<Record<string, unknown>> = [];
    (store.recordRunAuditEvent as ReturnType<typeof vi.fn>).mockImplementation(async (input: Record<string, unknown>) => {
      auditRows.push(input);
    });
    const {backend, pids} = makeCapturingBackend();
    // Expose the spawn-call counter through a stable getter over the capturing backend.
    const counter = {value: 0};
    const countingBackend: SandboxBackend = {
      capabilities: () => backend.capabilities(),
      prepare: () => backend.prepare({allowNetwork: true}),
      run: (command, options) => backend.run(command, options),
      runStreaming: (command, options) => {
        counter.value += 1;
        return backend.runStreaming(command, options);
      },
      dispose: () => backend.dispose(),
    };

    // Leg 1: a real long-lived child, held open.
    const leg1 = runVerificationCommand(store, worktreePath, "RUFU-1048", LONG_COMMAND, "test", undefined, makeLogger(), "merger", undefined, undefined, countingBackend);
    // Give leg 1 time to claim and spawn before the overlap attempt.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(counter.value).toBe(1);

    // Leg 2: the overlapping attempt for the SAME card.
    const leg2 = await runVerificationCommand(store, worktreePath, "RUFU-1048", SHORT_COMMAND, "build", undefined, makeLogger(), "executor", undefined, undefined, countingBackend);

    // The refusal is structured, carries a named reason, and NO command was spawned for it.
    expect(leg2.success).toBe(false);
    expect(leg2.exitCode).toBeNull();
    expect(leg2.legRefusal).toBeDefined();
    expect(leg2.legRefusal?.refusalCode).toBe("verification-leg-already-live");
    expect(leg2.legRefusal?.taskId).toBe("RUFU-1048");
    expect(counter.value).toBe(1); // the second leg's spawn provably never ran.

    // The audit row: ids/counts/fixed enums only — never command text, never cwd.
    const refusalRows = auditRows.filter((row) => row.mutationType === "verification:leg-refused");
    expect(refusalRows).toHaveLength(1);
    const metadata = refusalRows[0].metadata as Record<string, unknown>;
    expect(metadata.taskId).toBe("RUFU-1048");
    expect(metadata.refusalCode).toBe("verification-leg-already-live");
    expect(metadata.command).toBeUndefined();
    expect(metadata.cwd).toBeUndefined();

    const first = await leg1;
    expect(first.success).toBe(true);
    expect(pids).toHaveLength(1); // only leg 1 ever spawned.
  });

  it("(c) the same overlap for two DIFFERENT cards is admitted by both", async () => {
    const {worktreePath: pathA} = makeTempWorktree("card-a");
    const {worktreePath: pathB} = makeTempWorktree("card-b");
    const store = makeStore();
    const {backend} = makeCapturingBackend();

    const [a, b] = await Promise.all([
      runVerificationCommand(store, pathA, "CARD-A", LONG_COMMAND, "test", undefined, makeLogger(), "merger", undefined, undefined, backend),
      runVerificationCommand(store, pathB, "CARD-B", LONG_COMMAND, "test", undefined, makeLogger(), "executor", undefined, undefined, backend),
    ]);
    expect(a.success).toBe(true);
    expect(a.legRefusal).toBeUndefined();
    expect(b.success).toBe(true);
    expect(b.legRefusal).toBeUndefined();
  });

  it("(d) a caller with no taskId is unaffected: no claim, the command still runs", async () => {
    const {worktreePath} = makeTempWorktree("cardless");
    const store = makeStore();
    const {backend, pids} = makeCapturingBackend();

    const result = await runVerificationCommand(store, worktreePath, "", SHORT_COMMAND, "test", undefined, makeLogger(), "merger", undefined, undefined, backend);
    expect(result.success).toBe(true);
    expect(result.legRefusal).toBeUndefined();
    expect(pids).toHaveLength(1);
  });

  it("(e) a dead-pid claim is taken over and the takeover is reported", async () => {
    const {worktreesDir, worktreePath} = makeTempWorktree("card-stale");
    await seedRecord(worktreesDir, worktreePath, {
      taskId: "RUFU-1048",
      legId: "stale-leg",
      childPid: 2 ** 30 - 1, // cannot be alive.
      enginePid: 2 ** 30 - 1,
      hostname: hostname(),
      cwd: worktreePath,
      lane: "tool",
      startedAt: new Date().toISOString(),
      token: "stale-token",
    });
    const store = makeStore();
    const {backend, pids} = makeCapturingBackend();
    const logger = makeLogger();

    const result = await runVerificationCommand(store, worktreePath, "RUFU-1048", SHORT_COMMAND, "test", undefined, logger, "merger", undefined, undefined, backend);
    expect(result.success).toBe(true);
    expect(result.legRefusal).toBeUndefined();
    expect(pids).toHaveLength(1);
    // The takeover is recorded, not silent.
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining("took over stale durable leg record stale-leg"));
  });

  it("(f) an absent or throwing audit sink cannot fail or hang the refused call", async () => {
    const {worktreePath} = makeTempWorktree("card-a");
    const {backend} = makeCapturingBackend();

    // Throwing sink.
    const throwingStore = makeStore({
      recordRunAuditEvent: vi.fn(async () => {
        throw new Error("audit sink is hostile");
      }),
    });
    const leg1 = runVerificationCommand(throwingStore, worktreePath, "RUFU-1048", LONG_COMMAND, "test", undefined, makeLogger(), "merger", undefined, undefined, backend);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const refused = await runVerificationCommand(throwingStore, worktreePath, "RUFU-1048", SHORT_COMMAND, "build", undefined, makeLogger(), "executor", undefined, undefined, backend);
    expect(refused.legRefusal?.refusalCode).toBe("verification-leg-already-live");
    await leg1;

    // Hanging sink: the emit is fire-and-forget through the bounded seam, so the refused call
    // resolves without waiting for the sink.
    const hangingStore = makeStore({
      recordRunAuditEvent: vi.fn(() => new Promise(() => undefined)),
    });
    const leg1b = runVerificationCommand(hangingStore, worktreePath, "RUFU-1048", LONG_COMMAND, "test", undefined, makeLogger(), "merger", undefined, undefined, backend);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const refused2 = await runVerificationCommand(hangingStore, worktreePath, "RUFU-1048", SHORT_COMMAND, "build", undefined, makeLogger(), "executor", undefined, undefined, backend);
    expect(refused2.legRefusal?.refusalCode).toBe("verification-leg-already-live");
    await leg1b;
  });

  it("(g) a live leg of the same card at a DIFFERENT path in the same container refuses through the real seam (review B2)", async () => {
    // Two checkouts of the SAME card under one worktrees root — the shape two engine processes
    // produce when the same card is verified in two different directories.
    const root = mkdtempSync(join(tmpdir(), "rufu-1048-single-flight-"));
    tempRoots.push(root);
    const worktreesDir = join(root, ".worktrees");
    const pathA = join(worktreesDir, "card-a");
    const pathB = join(worktreesDir, "card-b");
    mkdirSync(pathA, {recursive: true});
    mkdirSync(pathB, {recursive: true});
    await seedRecord(worktreesDir, pathB, {
      taskId: "RUFU-1048",
      legId: "other-process-leg",
      enginePid: process.pid, // alive on this host.
      hostname: hostname(),
      cwd: pathB,
      lane: "merger",
      startedAt: new Date().toISOString(),
      token: "other-process-token",
    });

    const store = makeStore();
    const capturing = makeCapturingBackend();
    const {backend, pids} = capturing;
    const result = await runVerificationCommand(store, pathA, "RUFU-1048", SHORT_COMMAND, "test", undefined, makeLogger(), "executor", undefined, undefined, backend);

    expect(result.legRefusal).toBeDefined();
    expect(result.legRefusal?.refusalCode).toBe("verification-leg-already-live");
    expect(result.legRefusal?.priorLegId).toBe("other-process-leg");
    // The refusal is produced BEFORE any spawn: nothing ran, no pid was captured. The getter is
    // read AFTER the call (destructuring would snapshot it at 0 and prove nothing).
    expect(capturing.runStreamingCalls).toBe(0);
    expect(pids).toHaveLength(0);
  });
});