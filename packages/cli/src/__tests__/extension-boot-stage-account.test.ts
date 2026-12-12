import { describe, expect, it } from "vitest";
import {
  buildStoreBootStallResult,
  formatBootStages,
  summarizeBootStageAccount,
  TaskStoreBootTransientError,
} from "../extension.js";
import type { ObservedBootStage } from "../extension.js";

/*
FNXC:BootStageAccountClosure 2026-12-11-08:00 (RUFU-988):
The witnessed live line `connect=1ms applySchema=7755ms schemaBackend=7756ms (elapsed 30015ms of
the 30000ms budget).` accounted for 7756ms of 30015ms and left applySchema reading like the
culprit of a 74-percent hole. These pure-function cases pin the account-closure contract: the
covered/unattributed pair sums to elapsed for EVERY input (including the empty list), nesting and
repeated emissions never double-count, the phase running at the deadline renders IN-FLIGHT with
its measured-so-far time, and no credential material ever reaches the rendered line.
*/

function term(phase: string, durationMs: number, observedAtMs: number, ok = true): ObservedBootStage {
  return { phase, durationMs, ok, observedAtMs };
}

function started(phase: string, observedAtMs: number): ObservedBootStage {
  return { phase, durationMs: 0, ok: true, state: "started", observedAtMs };
}

describe("summarizeBootStageAccount closes the account for every input shape", () => {
  it("reproduces the witnessed live numbers and yields unattributedMs = 22259", () => {
    /*
    The exact witnessed shape: three completed terminal rows whose named times total 7756ms against
    a 30015ms elapsed budget. Nothing is open at the deadline, so the hole is named as the
    unattributed remainder after the last completed phase.
    */
    const rows = [term("connect", 1, 1), term("applySchema", 7755, 7756), term("schemaBackend", 7756, 7756)];
    const account = summarizeBootStageAccount(rows, 30_015);

    expect(account.coveredMs).toBe(7_756);
    expect(account.unattributedMs).toBe(22_259);
    expect(account.inFlightPhase).toBeNull();
    expect(account.inFlightMs).toBe(0);
    expect(account.coveredMs + account.unattributedMs).toBe(30_015);

    const line = formatBootStages(rows, 30_015);
    expect(line).toContain("connect=1ms applySchema=7755ms schemaBackend=7756ms");
    expect(line).toContain("unattributed=22259ms after schemaBackend");
  });

  it("names the innermost open phase IN-FLIGHT and truncates outer open phases at the next start", () => {
    const rows = [started("schemaBackend", 0), started("taskStore.init", 100)];
    const account = summarizeBootStageAccount(rows, 500);

    expect(account.inFlightPhase).toBe("taskStore.init");
    expect(account.inFlightMs).toBe(400);
    expect(account.coveredMs).toBe(500);
    expect(account.unattributedMs).toBe(0);
    expect(account.coveredMs + account.unattributedMs).toBe(500);

    const line = formatBootStages(rows, 500);
    expect(line).toContain("taskStore.init=400ms IN-FLIGHT");
    expect(line).not.toContain("schemaBackend=400ms");
  });

  it("counts nesting once: nested phases never double-count the covered measure", () => {
    /* schemaBackend covers [0,1000]; connect and applySchema are nested inside it. A naive sum of
       the printed numbers (1000 + 1 + 999) would overstate the account; the union must not. */
    const rows = [
      term("schemaBackend", 1_000, 1_000),
      term("connect", 1, 1),
      term("applySchema", 999, 1_000),
    ];
    const account = summarizeBootStageAccount(rows, 1_000);

    expect(account.coveredMs).toBe(1_000);
    expect(account.unattributedMs).toBe(0);
    expect(account.coveredMs + account.unattributedMs).toBe(1_000);
  });

  it("unions duplicate connect start/terminal pairs from the embedded retry loop", () => {
    /* The retry loop can emit connect twice with overlapping intervals; covered is the UNION
       measure (600), never the sum of the individual durations (600 + 200 = 800). */
    const rows = [
      started("connect", 0),
      term("connect", 600, 600),
      started("connect", 300),
      term("connect", 200, 500),
    ];
    const account = summarizeBootStageAccount(rows, 1_000);

    expect(account.coveredMs).toBe(600);
    expect(account.unattributedMs).toBe(400);
    expect(account.coveredMs + account.unattributedMs).toBe(1_000);
  });

  it("handles terminal rows with no start row (every existing mock) from their own duration", () => {
    const rows = [term("connect", 3, 5), term("applySchema", 10, 15)];
    const account = summarizeBootStageAccount(rows, 30_000);

    expect(account.coveredMs).toBe(13);
    expect(account.unattributedMs).toBe(29_987);
    expect(account.coveredMs + account.unattributedMs).toBe(30_000);
  });

  it("keeps the empty-list sentence and still names the full remainder at a budget", () => {
    const account = summarizeBootStageAccount([], 30_000);

    expect(account.coveredMs).toBe(0);
    expect(account.unattributedMs).toBe(30_000);
    expect(account.inFlightPhase).toBeNull();
    expect(account.coveredMs + account.unattributedMs).toBe(30_000);

    const line = formatBootStages([], 30_000);
    expect(line.startsWith("no boot stage completed before the deadline")).toBe(true);
    expect(line).toContain("unattributed=30000ms from boot start (no boot stage started)");
  });

  it("keeps the legacy single-argument output byte-identical", () => {
    const rows = [term("connect", 1, 1), term("applySchema", 7_755, 7_756), term("schemaBackend", 7_756, 7_756)];
    expect(formatBootStages(rows)).toBe("connect=1ms applySchema=7755ms schemaBackend=7756ms");
    expect(formatBootStages([])).toBe("no boot stage completed before the deadline");
    /* elapsedMs of 0 is the legacy form too. */
    expect(formatBootStages(rows, 0)).toBe("connect=1ms applySchema=7755ms schemaBackend=7756ms");
  });

  it("renders a FAILED terminal row exactly as the legacy renderer did", () => {
    expect(formatBootStages([term("connect", 20_242, 20_242, false)])).toBe("connect=20242ms FAILED");
  });

  it("never puts credential material into an in-flight + unattributed line", () => {
    /* The stall message itself may carry a URL-shaped host verbatim (RUFU-377); the attribution
       account renders phase labels and integers only and must reproduce none of it. */
    const rows = [term("connect", 1, 1), started("applySchema", 7_756)];
    const error = new TaskStoreBootTransientError(
      "fn extension TaskStore boot timed out after 30000ms at postgres://user:s3cret@db.internal:5432/fusion",
      30_000,
      rows,
      30_015,
    );
    const result = buildStoreBootStallResult("fn_task_show", error);

    expect(result.details.inFlightPhase).toBe("applySchema");
    expect(result.details.attribution).toContain("applySchema=");
    expect(result.details.attribution).toContain("IN-FLIGHT");
    expect(result.details.attribution).not.toMatch(/s3cret|postgres:\/\/|db\.internal/);
    expect(result.details.coveredMs + result.details.unattributedMs).toBe(result.details.elapsedMs);
  });
});