/**
 * The shutdown journal — durable, byte-capped, and written with no debug flag set.
 *
 * FNXC:BoundedShutdown 2026-11-23-06:12 (RUFU-928):
 * The defect this file replaces was that the pending list existed only on stderr and only when
 * `FUSION_DEBUG_SHUTDOWN` had been set in advance, which on three measured production hangs (22 min,
 * >150 s, >90 s on 2026-11-10) meant the evidence never existed. So the assertions here are mostly about
 * the record surviving the conditions under which it is actually needed: an unwritable directory, a cap
 * that has already been reached by a sibling process, and a restart loop that would otherwise grow the
 * file forever.
 */
import { mkdtempSync, mkdirSync, appendFileSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  SHUTDOWN_JOURNAL_FILENAME,
  SHUTDOWN_JOURNAL_MAX_LINES,
  createShutdownJournal,
  readShutdownJournalTail,
  shutdownJournalPath,
  type ShutdownJournalRow,
} from "../process/shutdown-journal.js";
import {
  SHUTDOWN_BUDGET_MS_DEFAULT,
  SHUTDOWN_KILL_GRACE_HEADROOM_MS,
  SHUTDOWN_KILL_GRACE_MS_DEFAULT,
  SHUTDOWN_STEP_BUDGET_MS_DEFAULT,
  parseShutdownMs,
  resolveShutdownBudget,
} from "../process/shutdown-budget.js";

describe("createShutdownJournal", () => {
  let rootDir = "";

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "fusion-journal-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("writes a ceiling row to disk with FUSION_DEBUG_SHUTDOWN unset", () => {
    // The whole point: no debug flag, no env var, and the record still lands.
    delete process.env.FUSION_DEBUG_SHUTDOWN;
    const journal = createShutdownJournal({ rootDir, env: {} });
    journal.append({
      phase: "ceiling",
      launchShape: "dashboard",
      budgetMs: 10_000,
      reason: "sigterm",
      inFlightStep: "engineManager.stopAll",
      pendingSteps: ["engineManager.stopAll"],
      abandonedSteps: ["engineManager.stopAll", "closeCentralCore"],
      completedSteps: ["logShutdownDiagnostics"],
      handleCount: 17,
      sessions: 3,
      auditSinkQueueDepth: 2,
      heapUsedBytes: 400_000_000,
      heapLimitBytes: 4_000_000_000,
    });

    expect(shutdownJournalPath(rootDir)).toBe(join(rootDir, ".fusion", "logs", SHUTDOWN_JOURNAL_FILENAME));
    const text = readFileSync(journal.path, "utf8");
    const rows = text.trim().split("\n").map((line) => JSON.parse(line) as ShutdownJournalRow);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      phase: "ceiling",
      pid: process.pid,
      inFlightStep: "engineManager.stopAll",
      heapUsedBytes: 400_000_000,
    });
    expect(typeof rows[0].at).toBe("string");
  });

  it("keeps every row a valid single JSON line and creates the logs directory", () => {
    const journal = createShutdownJournal({ rootDir, env: {} });
    journal.append({ phase: "requested", budgetMs: 10_000, reason: "sigterm" });
    journal.append({ phase: "step", step: "store.close", stepOutcome: "settled", elapsedMs: 5 });
    journal.append({ phase: "escalated", supervisorPid: 4242, reason: "supervisor-escalation" });

    const text = readFileSync(journal.path, "utf8");
    const lines = text.split("\n");
    expect(lines.at(-1)).toBe("");
    const rows = lines.slice(0, -1).map((line) => JSON.parse(line) as ShutdownJournalRow);
    expect(rows.map((row) => row.phase)).toEqual(["requested", "step", "escalated"]);
  });

  it("degrades silently when the journal target is unwritable", () => {
    // A FILE where the directory must be is the cheapest way to make `mkdirSync` fail for real.
    const blockedRoot = mkdtempSync(join(tmpdir(), "fusion-journal-blocked-"));
    try {
      mkdirSync(join(blockedRoot, ".fusion"), { recursive: true });
      writeFileSync(join(blockedRoot, ".fusion", "logs"), "not a directory", "utf8");
      const journal = createShutdownJournal({ rootDir: blockedRoot, env: {} });
      expect(() => journal.append({ phase: "requested", reason: "sigterm" })).not.toThrow();
      expect(journal.stats().writeFailures).toBe(1);
      expect(journal.stats().appended).toBe(0);
    } finally {
      rmSync(blockedRoot, { recursive: true, force: true });
    }
  });

  it("holds the line cap across repeated writes and counts what it suppressed", () => {
    const journal = createShutdownJournal({ rootDir, env: {}, maxLines: 3 });
    for (let i = 0; i < 10; i += 1) {
      journal.append({ phase: "step", step: `step.${i}`, stepOutcome: "settled", elapsedMs: 1 });
    }
    const stats = journal.stats();
    expect(stats.appended).toBe(3);
    expect(stats.suppressedByCap).toBe(7);
    const read = readShutdownJournalTail({ rootDir });
    expect(read.rows).toHaveLength(3);
    // Oldest-first retention: the `requested` row that establishes which process is being described
    // survives, and it is the NEWER rows that are refused.
    expect(read.rows[0].step).toBe("step.0");
  });

  it("holds the byte cap measured from disk, including bytes a sibling process already wrote", () => {
    const journal = createShutdownJournal({ rootDir, env: {}, maxBytes: 400 });
    journal.append({ phase: "requested", reason: "sigterm", completedSteps: ["a", "b", "c"] });
    const bytesAfterFirst = statSync(journal.path).size;

    // A sibling `fn` process appends out from under this one; the cap must not be assumed from zero.
    const foreign = `${JSON.stringify({ phase: "step", pid: 99, at: new Date().toISOString(), step: "foreign", stepOutcome: "settled", elapsedMs: 1 })}\n`;
    appendFileSync(journal.path, foreign.repeat(6), "utf8");

    const fresh = createShutdownJournal({ rootDir, env: {}, maxBytes: 400 });
    fresh.append({ phase: "ceiling", reason: "sigterm", pendingSteps: ["x".repeat(200)] });
    expect(fresh.stats().suppressedByCap).toBe(1);
    expect(statSync(journal.path).size).toBeLessThan(1_000);
    expect(bytesAfterFirst).toBeGreaterThan(0);
  });

  it("reads the tail without tripping over a malformed or truncated line", () => {
    const journal = createShutdownJournal({ rootDir, env: {} });
    journal.append({ phase: "requested", reason: "sigterm" });
    appendFileSync(journal.path, "{not json}\n", "utf8");
    appendFileSync(journal.path, '{"phase":"step"', "utf8"); // truncated tail, no newline

    const read = readShutdownJournalTail({ rootDir });
    expect(read.rows.map((row) => row.phase)).toEqual(["requested"]);
    // Both damaged lines are counted: an unparseable complete line and a tail with no terminator are
    // equally evidence of a truncated write, and neither may be read as "nothing to report".
    expect(read.malformed).toBe(2);
    expect(read.path).toBe(join(rootDir, ".fusion", "logs", SHUTDOWN_JOURNAL_FILENAME));
  });

  it("returns an empty tail rather than throwing when the file does not exist", () => {
    const read = readShutdownJournalTail({ rootDir: join(rootDir, "never-created") });
    expect(read.rows).toEqual([]);
    expect(read.malformed).toBe(0);
  });

  it("caps the tail read so diagnosis never reads an unbounded file", () => {
    const journal = createShutdownJournal({ rootDir, env: {}, maxLines: SHUTDOWN_JOURNAL_MAX_LINES });
    for (let i = 0; i < 40; i += 1) {
      journal.append({ phase: "step", step: `pad.${i}`.padEnd(60, "x"), stepOutcome: "settled", elapsedMs: 1 });
    }
    const read = readShutdownJournalTail({ rootDir, maxBytes: 500 });
    expect(read.rows.length).toBeLessThan(40);
    expect(read.truncated).toBe(true);
    // The first partial line cut by the read window is dropped whole, never parsed as malformed.
    expect(read.malformed).toBe(0);
  });
});

describe("shutdown budget knobs", () => {
  it("defaults to a 10 s ceiling, a 2 s step bound matching the audit-sink drain, and a 15 s grace", () => {
    const budget = resolveShutdownBudget({});
    expect(budget).toEqual({
      budgetMs: SHUTDOWN_BUDGET_MS_DEFAULT,
      stepBudgetMs: SHUTDOWN_STEP_BUDGET_MS_DEFAULT,
      killGraceMs: SHUTDOWN_KILL_GRACE_MS_DEFAULT,
      ceilingSource: "default",
    });
    expect(SHUTDOWN_STEP_BUDGET_MS_DEFAULT).toBe(2_000);
  });

  it("keeps the kill grace strictly greater than the ceiling for every budget an operator can set", () => {
    // The ordering invariant: escalation inside the child's own budget would destroy the only record of
    // what hung, so it must be unrepresentable rather than merely discouraged.
    for (const raw of ["1", "50", "2000", "9999", "10000", "10001", "60000", "600000"]) {
      const budget = resolveShutdownBudget({ FUSION_SHUTDOWN_BUDGET_MS: raw });
      expect(budget.killGraceMs).toBeGreaterThan(budget.budgetMs);
    }
    // A grace set at or below the ceiling is raised to budget + headroom, never taken as written.
    const squeezed = resolveShutdownBudget({
      FUSION_SHUTDOWN_BUDGET_MS: "8000",
      FUSION_SHUTDOWN_KILL_GRACE_MS: "1000",
    });
    expect(squeezed.budgetMs).toBe(8000);
    expect(squeezed.killGraceMs).toBe(8000 + SHUTDOWN_KILL_GRACE_HEADROOM_MS);
    // A longer grace than the default is honoured exactly as written.
    expect(resolveShutdownBudget({ FUSION_SHUTDOWN_KILL_GRACE_MS: "30000" }).killGraceMs).toBe(30_000);
  });

  it("never derives a step bound above the global ceiling", () => {
    expect(resolveShutdownBudget({ FUSION_SHUTDOWN_BUDGET_MS: "500" }).stepBudgetMs).toBe(500);
    expect(resolveShutdownBudget({ FUSION_SHUTDOWN_BUDGET_MS: "25" }).stepBudgetMs).toBe(25);
  });

  it("rejects non-numeric, non-positive, fractional, and out-of-range input back to the default", () => {
    for (const raw of ["", "   ", "abc", "0", "-5", "1.5", "NaN", "Infinity", "1e9", "600001"]) {
      expect(parseShutdownMs(raw, 1234)).toBe(1234);
      expect(resolveShutdownBudget({ FUSION_SHUTDOWN_BUDGET_MS: raw }).budgetMs).toBe(SHUTDOWN_BUDGET_MS_DEFAULT);
    }
    expect(parseShutdownMs(undefined, 1234)).toBe(1234);
    expect(parseShutdownMs(" 3000 ", 1234)).toBe(3000);
    // Inside the accepted range the value is taken exactly, including one below the 2 s step default.
    expect(parseShutdownMs("99", 1234)).toBe(99);
    expect(resolveShutdownBudget({ FUSION_SHUTDOWN_BUDGET_MS: "99" }).budgetMs).toBe(99);
    // Below the floor is refused rather than clamped: a 1 ms "budget" is a typo, and a clamp would
    // silently grant the operator the unbounded shutdown this module exists to remove.
    expect(parseShutdownMs("10", 1234)).toBe(1234);
  });

  it("names the ceiling source as env only when a usable override actually applied", () => {
    expect(resolveShutdownBudget({}).ceilingSource).toBe("default");
    expect(resolveShutdownBudget({ FUSION_SHUTDOWN_BUDGET_MS: "10000" }).ceilingSource).toBe("default");
    expect(resolveShutdownBudget({ FUSION_SHUTDOWN_BUDGET_MS: "8000" }).ceilingSource).toBe("env");
    // A rejected value is a default with a typo in it, and the record must say so.
    expect(resolveShutdownBudget({ FUSION_SHUTDOWN_BUDGET_MS: "bogus" }).ceilingSource).toBe("default");
  });
});
