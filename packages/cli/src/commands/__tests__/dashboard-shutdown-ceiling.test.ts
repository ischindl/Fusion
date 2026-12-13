/**
 * The ceiling as the dashboard shapes actually wire it — the record, not just the mechanism.
 *
 * FNXC:BoundedShutdown 2026-11-23-10:30 (RUFU-928):
 * The core orchestrator test proves the ceiling exists; this file proves the CLI wiring does not quietly
 * undo it. Every case here is one of the ways the 2026-11-10 production hangs stayed undiagnosed: the
 * pending list was reachable only under `FUSION_DEBUG_SHUTDOWN` (so the first test asserts it with that
 * flag explicitly deleted from the environment), telemetry could hold the exit it was reporting (so the
 * second gives it a rejecting sink and asserts the exit code is unchanged), and a stop issued after the
 * ceiling is exactly the ordering that wedged the shared embedded cluster (so the third asserts the
 * backend step never ran at all). Budgets are 40-80 ms with real timers per the no-slow-tests rule.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The heap descriptor comes from the published dashboard barrel. Mocked so this file tests the wiring
// rather than paying the dashboard barrel's transform cost, which is the CLI suite's known slow lane.
vi.mock("@fusion/dashboard", () => ({
  getBootHeapCeiling: () => ({ heapLimitBytes: 4_294_967_296, source: "v8-default" }),
}));

const { wireShutdownCeiling } = await import("../../lib/shutdown-ceiling.js");

/** A promise that never settles: the production hang's exact shape. */
function neverSettles(): Promise<never> {
  return new Promise<never>(() => undefined);
}

describe("dashboard shutdown ceiling wiring", () => {
  let rootDir = "";
  let debugWas: string | undefined;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "fusion-ceiling-"));
    // The defect was that this evidence needed a flag set in advance. Delete it, do not just leave it.
    debugWas = process.env.FUSION_DEBUG_SHUTDOWN;
    delete process.env.FUSION_DEBUG_SHUTDOWN;
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
    if (debugWas === undefined) delete process.env.FUSION_DEBUG_SHUTDOWN;
    else process.env.FUSION_DEBUG_SHUTDOWN = debugWas;
  });

  function readJournal(): Array<Record<string, unknown>> {
    const path = join(rootDir, ".fusion", "logs", "shutdown-journal.jsonl");
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it("records the hung step, the abandoned steps and a heap reading with no debug flag set", async () => {
    const lines: string[] = [];
    const exits: number[] = [];
    const { orchestrator } = wireShutdownCeiling({
      launchShape: "dashboard",
      rootDir,
      backendMode: "embedded",
      writeOperatorLine: (line) => { lines.push(line); },
      exitCode: () => 143,
      exitProcess: (code) => { exits.push(code); },
      plan: ["logShutdownDiagnostics", "disposeAsync", "engineManager.stopAll", "closeCentralCore"],
      // A budget small enough that the hung step spends the GLOBAL ceiling and not merely its own step
      // window: that is the shape in which no further step may start, which is what the naming proves.
      env: { FUSION_SHUTDOWN_BUDGET_MS: "80" },
    });

    await orchestrator.runStep("logShutdownDiagnostics", async () => undefined);
    await orchestrator.runStep("disposeAsync", () => neverSettles());
    await orchestrator.runStep("engineManager.stopAll", async () => undefined);
    await orchestrator.finish("sigterm");

    const rows = readJournal();
    const ceiling = rows.find((row) => row.phase === "ceiling");
    expect(ceiling).toBeTruthy();
    expect(ceiling?.inFlightStep).toBe("disposeAsync");
    expect(ceiling?.pendingSteps).toContain("disposeAsync");
    // Declared but never offered: the ceiling consumed the budget, so these are what the board skipped.
    expect(ceiling?.abandonedSteps).toEqual(expect.arrayContaining(["engineManager.stopAll", "closeCentralCore"]));
    expect(ceiling?.completedSteps).toEqual(["logShutdownDiagnostics"]);
    // The heap reading is the reason a heap question no longer needs a snapshot raced against the kill.
    expect(typeof ceiling?.heapUsedBytes).toBe("number");
    expect(ceiling?.heapLimitBytes).toBe(4_294_967_296);
    expect(ceiling?.launchShape).toBe("dashboard");
    expect(ceiling?.reason).toBe("sigterm");

    // The operator line is unconditional, names the journal, and the exit code is the one the shape asked
    // for (the restart contract reads the same lazily-evaluated code).
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("disposeAsync");
    expect(lines[0]).toContain("shutdown-journal.jsonl");
    expect(exits).toEqual([143]);
  });

  it("exits with the shape's own code and is not delayed by an audit sink that rejects", async () => {
    const exits: number[] = [];
    // A sink that rejects is the hostile case: the row is best-effort, so nothing about the exit may move.
    const hostileStore = {
      recordRunAuditEvent: () => Promise.reject(new Error("audit sink down")),
    };
    const { orchestrator } = wireShutdownCeiling({
      launchShape: "dashboard",
      rootDir,
      backendMode: "external",
      auditHost: hostileStore,
      exitCode: () => 0,
      exitProcess: (code) => { exits.push(code); },
      plan: ["disposeAsync", "closeCentralCore"],
      env: { FUSION_SHUTDOWN_BUDGET_MS: "80" },
    });

    const started = Date.now();
    await orchestrator.runStep("disposeAsync", () => neverSettles());
    await orchestrator.finish("sigterm");
    const elapsed = Date.now() - started;

    // Ceiling reached inside its own 80 ms budget plus scheduling slack. An audit write awaited here would
    // have pushed the exit past the bound this row exists to report on.
    expect(elapsed).toBeLessThan(1_000);
    expect(exits).toEqual([0]);
    const rows = readJournal();
    expect(rows.some((row) => row.phase === "ceiling")).toBe(true);
  });

  it("never reaches a backend stop once the ceiling has been spent", async () => {
    const stop = vi.fn(async () => undefined);
    const exits: number[] = [];
    const { orchestrator } = wireShutdownCeiling({
      launchShape: "dashboard",
      rootDir,
      backendMode: "embedded",
      exitCode: () => 143,
      exitProcess: (code) => { exits.push(code); },
      plan: ["disposeAsync", "backend.stop"],
      env: { FUSION_SHUTDOWN_BUDGET_MS: "60" },
    });

    await orchestrator.runStep("disposeAsync", () => neverSettles());
    // The ceiling is now spent, so a later step is abandoned rather than started.
    await orchestrator.runStep("backend.stop", stop);
    await orchestrator.finish("sigterm");

    // A stop issued after the ceiling is the ordering that signals a shared postmaster a live board has
    // already reconnected to. It must be unreachable, not merely late.
    expect(stop).not.toHaveBeenCalled();
    const rows = readJournal();
    const ceiling = rows.find((row) => row.phase === "ceiling");
    expect(ceiling?.abandonedSteps).toContain("backend.stop");
    expect(exits).toEqual([143]);
  });

  it("reports the budget it was given and keeps the supervisor grace above it", () => {
    const wiring = wireShutdownCeiling({
      launchShape: "serve",
      rootDir,
      exitCode: () => 0,
      env: { FUSION_SHUTDOWN_BUDGET_MS: "1200" },
    });
    expect(wiring.budgetMs).toBe(1_200);
    expect(wiring.stepBudgetMs).toBeLessThanOrEqual(wiring.budgetMs);
    // The ordering invariant: a supervisor that escalates inside the child's own budget destroys the only
    // record of what hung, so the grace is always strictly larger than the ceiling.
    expect(wiring.killGraceMs).toBeGreaterThan(wiring.budgetMs);
    expect(wiring.ceilingSource).toBe("env");
    expect(wiring.journalPath).toContain("shutdown-journal.jsonl");
  });
});
