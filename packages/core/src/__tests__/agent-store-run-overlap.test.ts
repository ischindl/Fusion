/*
FNXC:HeartbeatDispatchContention 2026-12-09-17:24 (RUFU-941):

These cases pin the honesty contract of AgentStore.getHeartbeatRunStats, the per-agentId dispatch-
contention stats the operator asked for: sessions in the window, overlap episodes, and mid-session
termination durations — all computed from persisted run rows, never from runlog spans (rows flush at
end of run, so row spans under-count duration; the measured example was 117 s of rows beside
3 260 963 ms of real elapsedMs).

The storage read seam (getRecentRuns) is stubbed at the instance level: the persistence read itself is
already exercised end-to-end by the PostgreSQL lane (satellite-stores.pg.test.ts), and this file's
subject is the computation — window membership, overlap pairing, the four-status split, the
measured-zero-versus-could-not-measure distinction, and per-agentId isolation. Two agents sharing a
display name never meet on this path: the helper reads no agent table and no name, so name-grouping
(24 registry rows named CEO — a separate mechanism owned elsewhere) cannot leak into these counts.
*/

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { AgentStore, AGENT_RUN_STATS_READ_LIMIT } from "../agents/agent-store.js";
import type { Agent, AgentHeartbeatRun } from "../types.js";
import type { AsyncDataLayer } from "../postgres/data-layer.js";

const AGENT_A = "agent-contention-a";
const AGENT_B = "agent-contention-b";

/** A run row seeded straight into the stubbed read; timestamps are relative to seeding time. */
function runRow(agentId: string, id: string, overrides: Partial<AgentHeartbeatRun> = {}): AgentHeartbeatRun {
  return {
    id,
    agentId,
    startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    endedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    status: "completed",
    ...overrides,
  };
}

describe("AgentStore heartbeat run contention stats (RUFU-941)", () => {
  let rootDir: string;
  let store: AgentStore;
  let seeded: AgentHeartbeatRun[];

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "fusion-run-stats-"));
    seeded = [];
    const asyncLayer = { db: {}, projectId: "proj_rufu_941" } as unknown as AsyncDataLayer;
    store = new AgentStore({ rootDir, asyncLayer });
    /*
     * Stub at the getRecentRuns seam with the storage helper's OWN semantics: filter by agentId,
     * newest-first, capped at the limit. The helper under test must therefore be correct on the
     * rows it is handed and must never assume storage already scoped them.
     */
    vi.spyOn(store, "getRecentRuns").mockImplementation(async (agentId: string, limit = 20) =>
      seeded
        .filter((run) => run.agentId === agentId)
        .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
        .slice(0, limit),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    void rm(rootDir, { recursive: true, force: true });
  });

  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  it("reports measured zero overlaps for a non-overlapping window", async () => {
    seeded.push(
      runRow(AGENT_A, "run-1", { status: "terminated", startedAt: minutesAgo(60), endedAt: minutesAgo(50) }),
      runRow(AGENT_A, "run-2", { status: "terminated", startedAt: minutesAgo(40), endedAt: minutesAgo(30) }),
      runRow(AGENT_A, "run-3", { status: "completed", startedAt: minutesAgo(20), endedAt: minutesAgo(15) }),
    );

    const stats = await store.getHeartbeatRunStats(AGENT_A, 60 * 60_000);
    expect(stats.complete).toBe(true);
    expect(stats.overlapEpisodes).toBe(0); // measured zero, not null
    expect(stats.byStatus).toEqual({ active: 0, completed: 1, terminated: 2, failed: 0 });
  });

  it("reports one overlap episode for two intersecting runs", async () => {
    seeded.push(
      runRow(AGENT_A, "run-1", { startedAt: minutesAgo(30), endedAt: minutesAgo(10) }),
      runRow(AGENT_A, "run-2", { startedAt: minutesAgo(20), endedAt: minutesAgo(5) }),
    );

    const stats = await store.getHeartbeatRunStats(AGENT_A, 60 * 60_000);
    expect(stats.overlapEpisodes).toBe(1);
  });

  it("counts an in-flight run overlapping a finished one, even when it started before the window", async () => {
    // An active run whose startedAt predates a one-hour window still participates: its interval's
    // effective end is `now`, which touches the window.
    seeded.push(
      runRow(AGENT_A, "run-live", { status: "active", startedAt: minutesAgo(180), endedAt: null }),
      runRow(AGENT_A, "run-done", { startedAt: minutesAgo(30), endedAt: minutesAgo(10) }),
    );

    const stats = await store.getHeartbeatRunStats(AGENT_A, 60 * 60_000);
    expect(stats.byStatus.active).toBe(1);
    expect(stats.byStatus.completed).toBe(1);
    expect(stats.overlapEpisodes).toBe(1);
  });

  it("classifies all four statuses separately, with terminated distinct from failed", async () => {
    seeded.push(
      runRow(AGENT_A, "run-active", { status: "active", endedAt: null }),
      runRow(AGENT_A, "run-completed", { status: "completed" }),
      runRow(AGENT_A, "run-terminated", { status: "terminated" }),
      runRow(AGENT_A, "run-failed", { status: "failed" }),
    );

    const stats = await store.getHeartbeatRunStats(AGENT_A, 60 * 60_000);
    expect(stats.byStatus).toEqual({ active: 1, completed: 1, terminated: 1, failed: 1 });
    // The only terminated run has a parseable pair, so durations carry one measurable row.
    expect(stats.terminatedDurations.count).toBe(1);
    expect(stats.terminatedDurations.unmeasurableCount).toBe(0);
  });

  it("reports avg and max for 413 s and 2 s terminated runs without collapsing them", async () => {
    // The operator's census shape: terminated runs are minutes-long, not short failures.
    const base = Date.now();
    seeded.push(
      runRow(AGENT_A, "run-long", {
        status: "terminated",
        startedAt: new Date(base - 413_000).toISOString(),
        endedAt: new Date(base - 2_000).toISOString(),
      }),
      runRow(AGENT_A, "run-short", {
        status: "terminated",
        startedAt: new Date(base - 4_000).toISOString(),
        endedAt: new Date(base - 2_000).toISOString(),
      }),
    );

    const stats = await store.getHeartbeatRunStats(AGENT_A, 60 * 60_000);
    expect(stats.terminatedDurations.count).toBe(2);
    expect(stats.terminatedDurations.avgMs).toBe(Math.round((411_000 + 2_000) / 2));
    expect(stats.terminatedDurations.maxMs).toBe(411_000);
  });

  it("reports an unparseable or missing endedAt as unmeasurable, never guessed", async () => {
    seeded.push(
      runRow(AGENT_A, "run-bad-end", { status: "terminated", endedAt: "not-a-timestamp" }),
      runRow(AGENT_A, "run-null-end", { status: "terminated", endedAt: null }),
      runRow(AGENT_A, "run-good", {
        status: "terminated",
        startedAt: minutesAgo(10),
        endedAt: minutesAgo(5),
      }),
    );

    const stats = await store.getHeartbeatRunStats(AGENT_A, 60 * 60_000);
    expect(stats.terminatedDurations.unmeasurableCount).toBe(2);
    expect(stats.terminatedDurations.count).toBe(1);
    expect(stats.terminatedDurations.avgMs).not.toBeNull();
    expect(stats.terminatedDurations.maxMs).not.toBeNull();

    // With no measurable pair at all, avg/max are null — could not measure, not zero.
    seeded = [
      runRow(AGENT_A, "run-bad-end", { status: "terminated", endedAt: "not-a-timestamp" }),
    ];
    const only = await store.getHeartbeatRunStats(AGENT_A, 60 * 60_000);
    expect(only.terminatedDurations.count).toBe(0);
    expect(only.terminatedDurations.avgMs).toBeNull();
    expect(only.terminatedDurations.maxMs).toBeNull();
    expect(only.terminatedDurations.unmeasurableCount).toBe(1);
  });

  it("keeps per-agentId isolation: two agents' overlaps never aggregate", async () => {
    // Display name is irrelevant on this path — the helper never reads the agent table — but the
    // isolation property the census needs is that one agent's runs cannot inflate another's counts.
    seeded.push(
      runRow(AGENT_A, "run-a1", { startedAt: minutesAgo(30), endedAt: minutesAgo(10) }),
      runRow(AGENT_A, "run-a2", { startedAt: minutesAgo(20), endedAt: minutesAgo(5) }),
      runRow(AGENT_B, "run-b1", { startedAt: minutesAgo(30), endedAt: minutesAgo(10) }),
      runRow(AGENT_B, "run-b2", { startedAt: minutesAgo(20), endedAt: minutesAgo(5) }),
    );

    const statsA = await store.getHeartbeatRunStats(AGENT_A, 60 * 60_000);
    const statsB = await store.getHeartbeatRunStats(AGENT_B, 60 * 60_000);
    expect(statsA.overlapEpisodes).toBe(1);
    expect(statsB.overlapEpisodes).toBe(1); // never 2
    expect(statsA.byStatus.terminated + statsA.byStatus.completed).toBe(2);
    expect(statsB.byStatus.terminated + statsB.byStatus.completed).toBe(2);
  });

  it("refuses to answer overlap on a truncated page: null, never a silent zero", async () => {
    // A full page means older runs may exist beyond it; the live row or the overlapping predecessor
    // could sit outside the page, so overlapEpisodes must be null while counts still report.
    for (let i = 0; i < AGENT_RUN_STATS_READ_LIMIT; i += 1) {
      seeded.push(runRow(AGENT_A, `run-fill-${i}`, { startedAt: minutesAgo(i + 1), endedAt: null }));
    }
    seeded.push(runRow(AGENT_A, "run-extra", { startedAt: minutesAgo(0.5), endedAt: minutesAgo(0.1) }));

    const stats = await store.getHeartbeatRunStats(AGENT_A, 60 * 60_000);
    expect(stats.complete).toBe(false);
    expect(stats.overlapEpisodes).toBeNull();
  });

  it("excludes runs that ended before the window and reports zero sessions when none ran", async () => {
    seeded.push(runRow(AGENT_A, "run-old", { startedAt: minutesAgo(180), endedAt: minutesAgo(170) }));

    const stats = await store.getHeartbeatRunStats(AGENT_A, 60 * 60_000);
    expect(stats.byStatus).toEqual({ active: 0, completed: 0, terminated: 0, failed: 0 });
    expect(stats.overlapEpisodes).toBe(0); // measured zero over an empty window
    expect(stats.complete).toBe(true);
  });

  it("rides the composed agent-detail read with its stats block", async () => {
    const agent = { id: AGENT_A, name: "Contention Agent", roles: ["custom"] } as unknown as Agent;
    vi.spyOn(store, "getAgent").mockResolvedValue(agent);
    vi.spyOn(store, "getHeartbeatHistory").mockResolvedValue([]);
    vi.spyOn(store, "getActiveHeartbeatRun").mockResolvedValue(null);
    vi.spyOn(store, "getCompletedHeartbeatRuns").mockResolvedValue([]);
    seeded.push(runRow(AGENT_A, "run-1", { status: "terminated", startedAt: minutesAgo(30), endedAt: minutesAgo(10) }));

    const detail = await store.getAgentDetail(AGENT_A);
    expect(detail).not.toBeNull();
    expect(detail?.heartbeatRunStats.overlapEpisodes).toBe(0);
    expect(detail?.heartbeatRunStats.windowMs).toBe(60 * 60_000);
    expect(detail?.heartbeatRunStats.byStatus.terminated).toBe(1);
  });
});