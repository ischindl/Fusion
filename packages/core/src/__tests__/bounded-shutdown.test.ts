/**
 * Bounded shutdown orchestrator — the ceiling, the per-step bound, and the label idempotency rule.
 *
 * FNXC:BoundedShutdown 2026-11-23-06:55 (RUFU-928):
 * These assertions exist because the production teardown had no reachable end (measured 22 min, >150 s,
 * and >90 s on 2026-11-10, all three needing SIGKILL). Each test drives the shape that broke: a step that
 * never settles, a step that throws, the same step reached from two call sites, and the ceiling arriving
 * before a step could start. Budgets are 25-150 ms with real timers per the no-slow-tests rule, and
 * `exitProcess` is injected so the ceiling is observed rather than executed against the test runner.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createShutdownOrchestrator } from "../process/bounded-shutdown.js";
import { createShutdownJournal, type ShutdownJournal, type ShutdownJournalRow } from "../process/shutdown-journal.js";

function fakeJournal(): ShutdownJournal & { rows: ShutdownJournalRow[] } {
  const rows: ShutdownJournalRow[] = [];
  return {
    rows,
    path: "<memory>",
    append: (row) => { rows.push(row as ShutdownJournalRow); },
    stats: () => ({ path: "<memory>", appended: rows.length, suppressedByCap: 0, writeFailures: 0, bytesWritten: 0 }),
  };
}

function ceilingRow(rows: ShutdownJournalRow[]): ShutdownJournalRow | undefined {
  return rows.find((row) => row.phase === "ceiling");
}

/** A promise that never settles: the exact shape of the production hang, no rejection, no resolution. */
function neverSettles(): Promise<never> {
  return new Promise<never>(() => undefined);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, ms); });
}

describe("createShutdownOrchestrator", () => {
  let rootDir = "";

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "fusion-shutdown-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("names a never-settling step as pending and force-exits inside the global budget", async () => {
    const journal = fakeJournal();
    const exits: number[] = [];
    const started = Date.now();
    const orchestrator = createShutdownOrchestrator({
      budgetMs: 120,
      stepBudgetMs: 400,
      launchShape: "serve",
      journal,
      exitProcess: (code) => { exits.push(code); },
      exitCode: () => 143,
    });

    const result = await orchestrator.runStep("engineManager.stopAll", () => neverSettles());
    await orchestrator.finish("sigterm");

    expect(result.outcome).toBe("timed-out");
    // The step bound was 400 ms but the global ceiling was 120 ms: the smaller bound must win, which is
    // what keeps total wall clock at `budgetMs` plus a turn instead of the sum of the step budgets.
    expect(Date.now() - started).toBeLessThan(300);
    expect(exits).toEqual([143]);
    expect(orchestrator.ceilingReached()).toBe(true);

    const ceiling = ceilingRow(journal.rows);
    // The abandoned step IS what the ceiling walked away from: it is still running, the orchestrator only
    // stopped waiting for it. Clearing the slot when a step is given up on would have the record claim
    // nothing was outstanding while the hang continued - so `inFlightStep` names it and stays non-null here.
    expect(ceiling?.inFlightStep).toBe("engineManager.stopAll");
    expect(ceiling?.pendingSteps).toEqual(["engineManager.stopAll"]);
    expect(ceiling?.reason).toBe("sigterm");
  });

  it("distinguishes what was still running from what never got a turn", async () => {
    const journal = fakeJournal();
    const exits: number[] = [];
    const reached: string[] = [];
    const orchestrator = createShutdownOrchestrator({
      budgetMs: 70,
      stepBudgetMs: 30,
      launchShape: "dashboard",
      journal,
      exitProcess: (code) => { exits.push(code); },
    });

    orchestrator.plan(["fast.a", "hung.b", "hung.c", "hung.d", "never.e"]);

    await orchestrator.runStep("fast.a", async () => { reached.push("fast.a"); });
    await orchestrator.runStep("hung.b", () => neverSettles());
    await orchestrator.runStep("hung.c", () => neverSettles());
    // By here ~60 ms of the 70 ms ceiling is spent; this step still starts, and the next one may not.
    await orchestrator.runStep("hung.d", () => neverSettles());
    await orchestrator.runStep("never.e", async () => { reached.push("never.e"); });

    expect(reached).toEqual(["fast.a"]);
    expect(exits).toEqual([0]);
    const ceiling = ceilingRow(journal.rows);
    // `pendingSteps` are the steps never seen to finish; `abandonedSteps` are the ones never started.
    // Merging them would make "what is still running" unanswerable from the one record that must say it.
    expect(ceiling?.pendingSteps).toEqual(expect.arrayContaining(["hung.b", "hung.c", "hung.d"]));
    expect(ceiling?.abandonedSteps).toEqual(["never.e"]);
    expect(ceiling?.completedSteps).toEqual(["fast.a"]);
  });

  it("does not let one over-budget step skip the rest of the teardown", async () => {
    const journal = fakeJournal();
    const reached: string[] = [];
    const exits: number[] = [];
    const orchestrator = createShutdownOrchestrator({
      budgetMs: 200,
      stepBudgetMs: 30,
      launchShape: "dashboard",
      journal,
      exitProcess: (code) => { exits.push(code); },
    });

    // `engineManager.stopAll` hangs: the documented reason engines outlive their shared backend, so the
    // steps after it must still run inside the remaining ceiling rather than be skipped as collateral.
    await orchestrator.runStep("engineManager.stopAll", () => neverSettles());
    await orchestrator.runStep("closeCentralCore", async () => { reached.push("closeCentralCore"); });

    expect(reached).toEqual(["closeCentralCore"]);
    expect(orchestrator.ceilingReached()).toBe(false);
    await orchestrator.finish("sigterm");
    expect(exits).toEqual([0]);
    expect(ceilingRow(journal.rows)?.pendingSteps).toEqual(["engineManager.stopAll"]);
    expect(ceilingRow(journal.rows)?.completedSteps).toEqual(["closeCentralCore"]);
  });

  it("records a throwing step by error class only and continues the sequence", async () => {
    const journal = fakeJournal();
    const exits: number[] = [];
    const ran: string[] = [];
    const orchestrator = createShutdownOrchestrator({
      budgetMs: 200,
      stepBudgetMs: 100,
      launchShape: "daemon",
      journal,
      exitProcess: (code) => { exits.push(code); },
    });

    await orchestrator.runStep("store.close", () => { throw new TypeError("password authentication failed for postgres://secret-host"); });
    ran.push("after");
    await orchestrator.runStep("backend.stop", async () => { ran.push("backend.stop"); });
    await orchestrator.finish("sigint");

    expect(ran).toEqual(["after", "backend.stop"]);
    // A throwing step is a skipped step, not a ceiling: the shutdown still completes gracefully.
    expect(exits).toEqual([0]);
    expect(orchestrator.ceilingReached()).toBe(false);
    const threw = journal.rows.find((row) => row.stepOutcome === "threw");
    expect(threw?.step).toBe("store.close");
    expect(threw?.errorName).toBe("TypeError");
    // The message is the thing that can carry a connection string, so it must not exist anywhere on disk.
    expect(JSON.stringify(journal.rows)).not.toContain("secret-host");
    expect(JSON.stringify(journal.rows)).not.toContain("password authentication");
  });

  it("runs one label exactly once even when two call sites reach for it", async () => {
    const journal = fakeJournal();
    let calls = 0;
    const orchestrator = createShutdownOrchestrator({
      budgetMs: 200,
      stepBudgetMs: 100,
      launchShape: "dashboard",
      journal,
      exitProcess: () => undefined,
    });

    // The dashboard's real shape: `hybridExecutor.shutdown` is reachable both from a dispose callback and
    // from the shutdown closure, which today doubles its worst-case wall clock.
    const [first, second] = await Promise.all([
      orchestrator.runStep("hybridExecutor.shutdown", async () => { calls += 1; await sleep(20); }),
      orchestrator.runStep("hybridExecutor.shutdown", async () => { calls += 1; await sleep(20); }),
    ]);
    await orchestrator.runStep("hybridExecutor.shutdown", async () => { calls += 1; });

    expect(calls).toBe(1);
    // Exactly one of the concurrent callers observed the settled step; the other was collapsed.
    expect([first.outcome, second.outcome].filter((o) => o === "settled")).toHaveLength(1);
    expect(orchestrator.steps().filter((step) => step.label === "hybridExecutor.shutdown")).toHaveLength(1);
  });

  it("engages the ceiling before any step when the budget is already spent", async () => {
    const journal = fakeJournal();
    const exits: number[] = [];
    let started = false;
    const orchestrator = createShutdownOrchestrator({
      budgetMs: 30,
      stepBudgetMs: 30,
      launchShape: "serve",
      journal,
      exitProcess: (code) => { exits.push(code); },
    });
    orchestrator.plan(["logShutdownDiagnostics", "clearHostTaskStores", "shutdownCentralBackendOnce"]);
    await sleep(45);

    const first = Date.now();
    await orchestrator.runStep("logShutdownDiagnostics", () => { started = true; });
    expect(started).toBe(false);
    expect(exits).toEqual([0]);
    // A spent ceiling must not add its own wait on top of the budget it already exhausted.
    expect(Date.now() - first).toBeLessThan(20);
    // Every declared step is named as skipped, not just the one this caller happened to offer: the
    // ceiling engaged mid-sequence and the rest of the teardown was never offered at all.
    expect(ceilingRow(journal.rows)?.abandonedSteps).toEqual([
      "logShutdownDiagnostics",
      "clearHostTaskStores",
      "shutdownCentralBackendOnce",
    ]);
  });

  it("ignores an abandoned step that settles after the ceiling, changing nothing", async () => {
    const journal = fakeJournal();
    const exits: number[] = [];
    let lateSettled = false;
    let resolveLate: (() => void) | null = null;
    const orchestrator = createShutdownOrchestrator({
      budgetMs: 60,
      stepBudgetMs: 60,
      launchShape: "serve",
      journal,
      exitProcess: (code) => { exits.push(code); },
    });

    await orchestrator.runStep("late", async () => {
      await new Promise<void>((resolve) => { resolveLate = resolve; });
      lateSettled = true;
    });
    await orchestrator.finish("sigterm");
    const rowsAtCeiling = journal.rows.length;
    const exitsAtCeiling = exits.length;
    resolveLate?.();
    await sleep(20);

    expect(lateSettled).toBe(true);
    // The late completion must not re-open the shutdown: no extra rows, and no second exit.
    expect(journal.rows).toHaveLength(rowsAtCeiling);
    expect(exits).toHaveLength(exitsAtCeiling);
  });

  it("replaces a throwing or garbage census probe with null instead of propagating it", async () => {
    const journal = fakeJournal();
    const exits: number[] = [];
    const orchestrator = createShutdownOrchestrator({
      budgetMs: 60,
      stepBudgetMs: 60,
      launchShape: "serve",
      journal,
      probes: {
        handleCount: () => { throw new Error("census unavailable"); },
        heapUsedBytes: () => 1234,
        // A probe reading a non-number is the same null as one that throws, never a NaN field.
        sessions: (() => "not-a-number") as unknown as () => number | null,
      },
      exitProcess: (code) => { exits.push(code); },
    });

    await orchestrator.runStep("hang", () => neverSettles());
    await orchestrator.finish("sigterm");

    const ceiling = ceilingRow(journal.rows);
    expect(ceiling?.handleCount).toBeNull();
    expect(ceiling?.heapUsedBytes).toBe(1234);
    expect(ceiling?.sessions).toBeNull();
    expect(exits).toEqual([0]);
  });

  it("fills a missing heap probe from the V8 statistics rather than reporting nothing", async () => {
    // FNXC:BoundedShutdown 2026-11-23-10:20 (RUFU-928): the CLI injects the dashboard's heap-ceiling
    // descriptors, but core must not import @fusion/dashboard to read them. With no injection the ceiling
    // still answers the heap question from `v8.getHeapStatistics()`, because "a ceiling engaged by a process
    // that was near its ceiling" is the fact the operator needs and a null is not an answer.
    const journal = fakeJournal();
    const orchestrator = createShutdownOrchestrator({
      budgetMs: 60,
      stepBudgetMs: 60,
      launchShape: "daemon",
      journal,
      exitProcess: () => undefined,
    });

    await orchestrator.runStep("hang", () => neverSettles());
    await orchestrator.finish("sigterm");

    const ceiling = ceilingRow(journal.rows);
    expect(typeof ceiling?.heapUsedBytes).toBe("number");
    expect(ceiling!.heapUsedBytes!).toBeGreaterThan(0);
    expect(typeof ceiling?.heapLimitBytes).toBe("number");
    expect(ceiling!.heapLimitBytes!).toBeGreaterThan(0);
  });

  it("lets a hostile ceiling reporter change nothing, including the exit code", async () => {
    const journal = fakeJournal();
    const exits: number[] = [];
    const orchestrator = createShutdownOrchestrator({
      budgetMs: 60,
      stepBudgetMs: 60,
      launchShape: "serve",
      journal,
      exitProcess: (code) => { exits.push(code); },
      exitCode: () => 143,
      onCeiling: () => { throw new Error("audit sink rejected"); },
    });

    await orchestrator.runStep("hang", () => neverSettles());
    await orchestrator.finish("sigterm");
    expect(exits).toEqual([143]);
  });

  it("bounds total wall clock at budgetMs plus one turn with a never-settling first step", async () => {
    const journal = fakeJournal();
    const started = Date.now();
    const orchestrator = createShutdownOrchestrator({
      budgetMs: 100,
      stepBudgetMs: 100,
      launchShape: "daemon",
      journal,
      exitProcess: () => undefined,
    });
    await orchestrator.runStep("first", () => neverSettles());
    await orchestrator.finish("sigterm");
    expect(Date.now() - started).toBeLessThan(180);
  });

  it("writes the ceiling record to the durable journal on disk, not only the injected rows", async () => {
    const journal = createShutdownJournal({ rootDir, env: {} });
    const orchestrator = createShutdownOrchestrator({
      budgetMs: 60,
      stepBudgetMs: 60,
      launchShape: "serve",
      journal,
      exitProcess: () => undefined,
      probes: { heapUsedBytes: () => 4096, heapLimitBytes: () => 8192, handleCount: () => 3 },
    });
    await orchestrator.runStep("hang", () => neverSettles());
    await orchestrator.finish("sigterm");

    const text = readFileSync(journal.path, "utf8");
    const rows = text.trim().split("\n").map((line) => JSON.parse(line) as ShutdownJournalRow);
    const ceiling = ceilingRow(rows);
    expect(ceiling?.heapUsedBytes).toBe(4096);
    expect(ceiling?.heapLimitBytes).toBe(8192);
    expect(ceiling?.pendingSteps).toEqual(["hang"]);
  });

  it("records the reason a signal handler noted instead of the construction default", async () => {
    const journal = fakeJournal();
    const orchestrator = createShutdownOrchestrator({
      budgetMs: 60,
      stepBudgetMs: 60,
      launchShape: "dashboard",
      journal,
      exitProcess: () => undefined,
      reason: "sigterm",
    });
    orchestrator.noteRequest("restart");
    await orchestrator.runStep("hang", () => neverSettles());
    expect(journal.rows.some((row) => row.phase === "step")).toBe(true);
    expect(ceilingRow(journal.rows)?.reason).toBe("restart");
  });

  it("never throws out of runStep or finish, even for a hostile journal", async () => {
    const journal = fakeJournal();
    const orchestrator = createShutdownOrchestrator({
      budgetMs: 60,
      stepBudgetMs: 60,
      launchShape: "serve",
      journal,
      exitProcess: () => undefined,
    });
    await expect(orchestrator.runStep("rejects", () => Promise.reject(new RangeError("no"))))
      .resolves.toMatchObject({ outcome: "threw" });

    const hostile = fakeJournal();
    hostile.append = () => { throw new Error("journal exploded"); };
    const second = createShutdownOrchestrator({
      budgetMs: 60,
      stepBudgetMs: 60,
      launchShape: "serve",
      journal: hostile,
      exitProcess: () => undefined,
    });
    await expect(second.runStep("ok", async () => undefined)).resolves.toMatchObject({ outcome: "settled" });
    await expect(second.runStep("hangs", () => neverSettles())).resolves.toMatchObject({ outcome: "timed-out" });
    await expect(second.finish("sigterm")).resolves.toBeUndefined();
  });
});
