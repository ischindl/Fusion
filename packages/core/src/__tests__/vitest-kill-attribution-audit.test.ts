import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CORE_RUN_AUDIT_EMIT_TIMEOUT_MS,
  type RunAuditSinkHost,
} from "../run-audit/emit-bounded-run-audit.js";
import {
  VITEST_ATTRIBUTION_UNAVAILABLE_MUTATION_TYPE,
  VITEST_ATTRIBUTION_AUDIT_REFRESH_FLOOR_MS,
  recordVitestKillAttribution,
  resetVitestAttributionAuditWindows,
  type VitestAttributionAuditRecord,
} from "../process/vitest-attribution-audit.js";
import { recordVitestKillAttribution as recordVitestKillAttributionGate } from "../index.gate.js";

/*
FNXC:VitestKillScopeAttribution 2026-12-04-00:11 (RUFU-1136):
RUFU-760 left the fail-open direction in place on purpose — an unreadable cwd is never treated as
foreign — so on a host with no readable proc table the SIGKILL set is the whole machine. The notice
that tells the operator that is one surface; this file pins the other half, the durable record that
makes "how often did we kill machine-wide?" answerable. Fake timers throughout: the bound is a
15-minute window and no test here waits in real time for it, per the repo's no-slow-tests rule.
*/

type SinkMode = "absent" | "ok" | "throw" | "reject" | "never" | "late-resolve" | "late-reject";

function fakeHost(mode: SinkMode = "ok") {
  const rows: Array<Record<string, unknown>> = [];
  let settle: (() => void) | null = null;
  const recordRunAuditEvent = ((input: Record<string, unknown>) => {
    rows.push(input);
    if (mode === "throw") throw new Error("audit sink boom");
    if (mode === "reject") return Promise.reject(new Error("audit sink down"));
    if (mode === "never") return new Promise<void>(() => { /* never settles */ });
    if (mode === "late-resolve") {
      return new Promise<void>((resolve) => { settle = () => resolve(); });
    }
    if (mode === "late-reject") {
      return new Promise<void>((_resolve, reject) => { settle = () => reject(new Error("late audit rejection")); });
    }
    return undefined;
  }) as unknown as NonNullable<RunAuditSinkHost>["recordRunAuditEvent"];
  const host = (mode === "absent" ? {} : { recordRunAuditEvent }) as RunAuditSinkHost;
  return { host, rows, settle: () => settle?.() };
}

function degradedRecord(over: Partial<VitestAttributionAuditRecord> = {}): VitestAttributionAuditRecord {
  return {
    source: "dashboard-kill",
    state: "unavailable",
    killedCount: 2,
    candidateCount: 2,
    unattributedCount: 2,
    ...over,
  };
}

/** Settles the sink's own bound so a hanging or late-settling row cannot leak past a case. */
async function drainEmitBound(): Promise<void> {
  await vi.advanceTimersByTimeAsync(CORE_RUN_AUDIT_EMIT_TIMEOUT_MS);
}

beforeEach(() => {
  resetVitestAttributionAuditWindows();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("recordVitestKillAttribution", () => {
  it("writes NOTHING for an attributed kill — the row marks an absent guarantee, not a present one", async () => {
    vi.useFakeTimers();
    const { host, rows } = fakeHost();

    const result = await recordVitestKillAttribution(host, degradedRecord({ state: "attributed" }));

    expect(result.outcome).toBe("attribution-in-force");
    expect(rows).toEqual([]);
  });

  /*
  FNXC:VitestKillScopeAttribution 2026-12-05-01:29 (RUFU-1136):
  Code review N1 (blocking). Both call sites scan on every keypress and on every memory-pressure sample,
  and the memory-pressure guard fires on memory pressure rather than on vitest count, so on a host with
  no proc table an EMPTY degraded scan is routine. Recording it spent the per-`(source, state)` bucket,
  so the real machine-wide SIGKILL that followed inside 15 minutes came back `window-deduplicated` and
  persisted nothing — the answer to "how often did we kill machine-wide?" was low by construction, on
  exactly the population whose blast radius is the whole machine. These two cases are the pair the
  finding asked for: an empty degraded pass writes nothing, and the kill after it still gets its row.
  Both are red against the pre-fix writer, which claimed the window for any non-attributed state.
  */
  it.each([
    { label: "an idle host with nothing to signal", killedCount: 0, candidateCount: 0 },
    // The probe found candidates and every SIGKILL lost the race — nothing was signalled either.
    { label: "a scan whose every signal failed", killedCount: 0, candidateCount: 3 },
  ])(
    "writes NOTHING for a degraded pass with no impact: $label",
    async ({ killedCount, candidateCount }) => {
      vi.useFakeTimers();
      const { host, rows } = fakeHost();

      const result = await recordVitestKillAttribution(
        host,
        degradedRecord({ killedCount, candidateCount }),
      );

      expect(result.outcome).toBe("no-impact");
      expect(rows).toEqual([]);
    },
  );

  it("does not spend the window on an empty degraded scan, so the next machine-wide kill keeps its row", async () => {
    vi.useFakeTimers();
    const { host, rows } = fakeHost();

    // A memory-pressure pass over a host with no vitest running at all. Same `(source, state)` as the
    // kill below — a different key would dodge the very bucket this case is about.
    const emptyPass = await recordVitestKillAttribution(
      host,
      degradedRecord({ source: "tui-auto-kill", killedCount: 0, candidateCount: 0, unattributedCount: 0 }),
    );
    expect(emptyPass.outcome).toBe("no-impact");

    // The kill this card's promise is about: unattended, machine-wide, minutes later in the SAME window.
    const realKill = await recordVitestKillAttribution(
      host,
      degradedRecord({ source: "tui-auto-kill", killedCount: 4, candidateCount: 4, unattributedCount: 4 }),
    );

    expect(realKill.outcome).toBe("attempted");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toEqual({
      source: "tui-auto-kill",
      state: "unavailable",
      killedCount: 4,
      candidateCount: 4,
      unattributedCount: 4,
    });
  });

  it.each(["partial", "unavailable", "unscoped"] as const)(
    "writes exactly one row for a %s kill, carrying exactly the five documented keys",
    async (state) => {
      vi.useFakeTimers();
      const { host, rows } = fakeHost();

      const result = await recordVitestKillAttribution(host, degradedRecord({ state }));

      expect(result.outcome).toBe("attempted");
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.mutationType).toBe(VITEST_ATTRIBUTION_UNAVAILABLE_MUTATION_TYPE);
      expect(row.domain).toBe("database");
      expect(row.target).toBe("vitest-kill");
      // Synthetic identity: this row is authored by no agent and belongs to no heartbeat run.
      expect(row.agentId).toBe("vitest-attribution");
      expect(String(row.runId)).toContain("dashboard-kill");
      expect(row.metadata).toEqual({
        source: "dashboard-kill",
        state,
        killedCount: 2,
        candidateCount: 2,
        unattributedCount: 2,
      });
      // Closed-set discipline: five keys, and nothing identifier-shaped anywhere in the payload.
      expect(Object.keys(row.metadata as object).sort()).toEqual([
        "candidateCount",
        "killedCount",
        "source",
        "state",
        "unattributedCount",
      ]);
      expect(JSON.stringify(row)).not.toMatch(/cwd|pid[^s]|\/home\/|proc\//i);
    },
  );

  it("bounds a repeating degradation to one row per window and re-announces after the floor", async () => {
    vi.useFakeTimers();
    const { host, rows } = fakeHost();

    await recordVitestKillAttribution(host, degradedRecord());
    await recordVitestKillAttribution(host, degradedRecord({ killedCount: 9, candidateCount: 9 }));
    expect(rows).toHaveLength(1);
    // The counts name the FIRST kill of the window, never a running total: folding a fluctuating
    // count into the row identity would make every kill of a sustained episode a new row.
    expect((rows[0]!.metadata as Record<string, unknown>).killedCount).toBe(2);

    // The window is a bucket of a fixed floor (the bucket is what the runId carries), exactly like
    // RUFU-318's wedge-renotify bound, so the boundary is calendar-aligned rather than rolling from
    // the first emit. Compute the real distance to the next boundary instead of assuming one.
    const msToNextBucket =
      VITEST_ATTRIBUTION_AUDIT_REFRESH_FLOOR_MS - (Date.now() % VITEST_ATTRIBUTION_AUDIT_REFRESH_FLOOR_MS);
    await vi.advanceTimersByTimeAsync(msToNextBucket - 1);
    await recordVitestKillAttribution(host, degradedRecord());
    expect(rows).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await recordVitestKillAttribution(host, degradedRecord({ killedCount: 5 }));
    expect(rows).toHaveLength(2);
    expect((rows[1]!.metadata as Record<string, unknown>).killedCount).toBe(5);
  });

  it("windows each (source, state) independently, so a new kind of degradation is never swallowed", async () => {
    vi.useFakeTimers();
    const { host, rows } = fakeHost();

    await recordVitestKillAttribution(host, degradedRecord({ source: "dashboard-kill", state: "unavailable" }));
    // Same source, different state: a different fact, so it is not this window's duplicate.
    await recordVitestKillAttribution(host, degradedRecord({ source: "dashboard-kill", state: "partial" }));
    // Different source, same state: the auto-kill fires with nobody at the keyboard, which is a
    // different question and earns its own row.
    await recordVitestKillAttribution(host, degradedRecord({ source: "tui-auto-kill", state: "unavailable" }));
    // The fourth call is the shape the bound exists for: a repeat of an open window.
    await recordVitestKillAttribution(host, degradedRecord({ source: "tui-kill", state: "unscoped" }));
    await recordVitestKillAttribution(host, degradedRecord({ source: "tui-kill", state: "unscoped" }));

    expect(rows).toHaveLength(4);
  });

  it.each(["absent", "throw", "reject", "never", "late-resolve", "late-reject"] as const)(
    "leaves the caller's outcome identical against a %s sink, and bounds a hang by the emit seam",
    async (mode) => {
      vi.useFakeTimers();
      const { host, rows, settle } = fakeHost(mode);

      let settled: { outcome: string } | null = null;
      // The sink is invoked synchronously, before the first await, so the kill's caller learns
      // immediately that telemetry cannot alter its answer.
      const pending = recordVitestKillAttribution(host, degradedRecord()).then((result) => {
        settled = result;
        return result;
      });

      if (mode === "never" || mode.startsWith("late-")) {
        // Short of the seam's own deadline the caller is still waiting — the hang is bounded, not
        // absent, and no test here waits in real time for it.
        await vi.advanceTimersByTimeAsync(CORE_RUN_AUDIT_EMIT_TIMEOUT_MS - 1);
        expect(settled).toBe(null);
        settle();
        await vi.advanceTimersByTimeAsync(1);
      }
      const result = await pending;

      // Identical for every sink health, including the hostile ones: telemetry never changes the
      // answer a kill gets, and never rejects into the caller's error path.
      expect(result.outcome).toBe("attempted");
      if (mode === "absent") expect(rows).toEqual([]);
      else expect(rows.length).toBeGreaterThanOrEqual(1);
    },
  );

  it("keeps the window claimed even against a hostile sink, so a broken store cannot produce a row per kill", async () => {
    vi.useFakeTimers();
    const { host, rows, settle } = fakeHost("never");

    let firstOutcome: string | null = null;
    const first = recordVitestKillAttribution(host, degradedRecord()).then((result) => {
      firstOutcome = result.outcome;
    });
    // The sink never settles, so only the seam's own deadline releases the caller.
    await drainEmitBound();
    await first;
    expect(firstOutcome).toBe("attempted");
    settle();
    // Still inside the window whose claim was taken before the emit was attempted.
    const second = await recordVitestKillAttribution(host, degradedRecord());
    expect(second.outcome).toBe("window-deduplicated");
    expect(rows).toHaveLength(1);
  });

  /*
  FNXC:VitestKillScopeAttribution 2026-12-04-00:11 (RUFU-1136):
  `index.gate.ts` is the barrel the `engine-core` merge-gate project aliases `@fusion/core` to; a
  symbol exported only from `index.ts` binds `undefined` there while lint, typecheck, build and every
  scoped suite stay green (the RUFU-453 / RUFU-1222 family). Pinned by module identity.
  */
  it("is exposed from BOTH core barrels (index + index.gate stay in sync)", async () => {
    const { recordVitestKillAttribution: fromFullBarrel } = await import("../index.js");
    expect(typeof recordVitestKillAttributionGate).toBe("function");
    expect(fromFullBarrel).toBe(recordVitestKillAttribution);
    expect(recordVitestKillAttributionGate).toBe(recordVitestKillAttribution);
  });
});
