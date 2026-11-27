import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

/*
FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):

The fence above has a boundary this card's own first pass sat on. RUFU-783 (`64329e1de0`) moved the close
of a healthy run INTO the accepted `fn_heartbeat_done` execute, so the fence now arms at the closing
boundary of every healthy run, not only at a watchdog termination. With a zero-row allowance the boundary's
own tail disappears: the done's `tool_result` row - the row that pairs with the `tool` row the census and
the run-log viewer both read - and the closing assistant text. With an unbounded allowance the 922-cycle
leak is simply back. So `completed` seeds a bounded row budget (`RUN_LOG_TERMINAL_TAIL_ROWS`) and
`terminated`/`failed` seed zero; the file then hard-closes either way.
*/

/*
FNXC:RunLogTerminalFence 2026-11-22-02:10 (RUFU-524):

A heartbeat run's JSONL log is supposed to be a closed artifact once the run is terminal. Measured on
`.fusion/agents/agent-ce645ede-runlogs-<runId>.jsonl` across 8,387 files: 174 episodes held two or more
`fn_heartbeat_done` cycles and 8,826 cycles in total, the worst file (`run-451c5d7b`) holding 922 — each
cycle exactly one `tool` row plus one `tool_result` at `durationMs: 1`, 2-8 s apart, 36 episodes still
growing inside the last 24 h. While that file grew, the run's own row said `terminated`.

The writer cannot rely on the runtime: `session.dispose()` demonstrably does not stop a provider loop
from emitting, so the guarantee is placed HERE, at the write side. Once a run row is persisted with a
terminal status, `AgentStore.appendRunLog` refuses that runId: no file append, no `run:log` fan-out to
the dashboard SSE stream, no throw into the runtime append loop. Appends for a run this process never
persisted terminal (a legacy run, or one still active) behave exactly as before — the fence drops only
proven-terminal runIds.
*/

import type { AgentHeartbeatRun, AgentLogEntry } from "../types.js";
import { AgentStore, RUN_LOG_TERMINAL_TAIL_ROWS } from "../agents/agent-store.js";
import type { AsyncDataLayer } from "../postgres/data-layer.js";

const AGENT_ID = "agent-zombie-1";

type RunRow = { agentId: string; data: AgentHeartbeatRun };
type AgentRow = Record<string, unknown>;

/**
 * A backend-table double small enough to read: `saveRun` writes one upsert chain and the run/agent reads
 * take the rows back. Only the run and agent tables are faked — the run-log file, which is what this
 * contract is about, is the real implementation writing into a temp directory.
 *
 * Routing is by the SHAPE of the row/selection, because the store reaches several tables through one
 * `QueryHandle`: an insert whose row carries `agentId` is a run row, one carrying `roles` is an agent row
 * (a heartbeat event carries neither and is simply swallowed), and a selection naming `agentId` reads the
 * run table while any other selection reads the agent table. Answering every read with every row is what
 * made `endHeartbeatRun` hand a run record to `parseAgent` and raise "Agent roles contain an unknown
 * capability" — the crash, not the fence, and the reason the two self-close cases could not reach the
 * assertion they were written for.
 */
function fakeBackendTables() {
  const runRows = new Map<string, RunRow>();
  const agentRows = new Map<string, AgentRow>();
  const readsRunTable = (selection: unknown): boolean =>
    !!selection && typeof selection === "object" && "agentId" in (selection as Record<string, unknown>);
  const handle = {
    insert: () => ({
      values: (row: Record<string, unknown>) => ({
        onConflictDoUpdate: () => {
          if ("agentId" in row) runRows.set(String(row.id), { agentId: String(row.agentId), data: row.data as AgentHeartbeatRun });
          else if ("roles" in row) agentRows.set(String(row.id), row);
          return Promise.resolve();
        },
      }),
    }),
    select: (selection?: unknown) => ({
      from: () => ({
        where: () => Promise.resolve(readsRunTable(selection) ? [...runRows.values()] : [...agentRows.values()]),
      }),
    }),
  };
  const asyncLayer = { db: handle, projectId: "proj_rufu_524_fence" } as unknown as AsyncDataLayer;
  /** A heartbeat event is only valid for an agent that exists, so the fixture states one. */
  const seedAgent = (agentId: string) => {
    agentRows.set(agentId, {
      id: agentId,
      name: agentId,
      role: "custom",
      roles: ["custom"],
      state: "idle",
      taskId: null,
      createdAt: "2026-11-22T00:00:00.000Z",
      updatedAt: "2026-11-22T00:00:00.000Z",
      lastHeartbeatAt: null,
      metadata: {},
      data: {},
    });
  };
  return { asyncLayer, runRows, agentRows, seedAgent };
}

function runRecord(runId: string, overrides: Partial<AgentHeartbeatRun> = {}): AgentHeartbeatRun {
  return {
    id: runId,
    agentId: AGENT_ID,
    startedAt: "2026-11-22T00:00:00.000Z",
    endedAt: null,
    status: "active",
    ...overrides,
  } as AgentHeartbeatRun;
}

/** One zombie cycle: the `fn_heartbeat_done` tool row and its instant `tool_result`, as the census saw them. */
function doneCycle(index: number): AgentLogEntry[] {
  const timestamp = new Date(Date.UTC(2026, 10, 22, 3, 44, index)).toISOString();
  return [
    { timestamp, taskId: "", text: "fn_heartbeat_done", type: "tool" },
    { timestamp, taskId: "", text: "fn_heartbeat_done", type: "tool_result", durationMs: 1 },
  ];
}

describe("AgentStore terminal-run run-log fence (RUFU-524)", () => {
  let rootDir: string;
  let table: ReturnType<typeof fakeBackendTables>;
  let store: AgentStore;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  const logFile = (runId: string) => join(rootDir, "agents", `${AGENT_ID}-runlogs-${runId}.jsonl`);

  async function persistedLineCount(runId: string): Promise<number> {
    try {
      const raw = await readFile(logFile(runId), "utf8");
      return raw.split("\n").filter((line) => line.trim().length > 0).length;
    } catch {
      return -1; // file does not exist
    }
  }

  async function appendCyclesOn(target: AgentStore, runId: string, rounds: number): Promise<void> {
    for (let round = 0; round < rounds; round++) {
      for (const entry of doneCycle(round)) {
        await target.appendRunLog(AGENT_ID, runId, entry);
      }
    }
  }

  async function appendCycles(runId: string, rounds: number): Promise<void> {
    await appendCyclesOn(store, runId, rounds);
  }

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "fusion-run-log-fence-"));
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(rootDir, "agents"), { recursive: true });
    table = fakeBackendTables();
    table.seedAgent(AGENT_ID);
    store = new AgentStore({ rootDir, asyncLayer: table.asyncLayer });
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    warnSpy.mockRestore();
    store.close();
    await rm(rootDir, { recursive: true, force: true });
  });

  it("freezes the run log at the terminal write while the zombie keeps emitting", async () => {
    await store.saveRun(runRecord("run-451c5d7b"));
    await appendCycles("run-451c5d7b", 1);
    const frozenAt = await persistedLineCount("run-451c5d7b");
    expect(frozenAt).toBe(2);

    // The recovery path's durable verdict: this run is over.
    await store.saveRun(runRecord("run-451c5d7b", { status: "terminated", endedAt: "2026-11-22T03:44:00.000Z" }));

    // 80 more cycles of emission continue, exactly as the disposed-but-never-sStopped session did.
    await appendCycles("run-451c5d7b", 40);

    expect(await persistedLineCount("run-451c5d7b")).toBe(frozenAt);
    // A frozen file still reads back the rows it legitimately holds.
    expect(await store.getRunLogs(AGENT_ID, "run-451c5d7b")).toHaveLength(frozenAt);
  });

  it("emits no run:log frame for a fenced append, so the dashboard SSE stream stops too", async () => {
    await store.saveRun(runRecord("run-live"));
    const frames: Array<{ runId: string }> = [];
    store.on("run:log", (_agentId, runId, _entry) => frames.push({ runId }));

    await appendCycles("run-live", 1);
    expect(frames).toHaveLength(2);

    await store.endHeartbeatRun("run-live", "terminated");
    await appendCycles("run-live", 10);

    expect(frames).toHaveLength(2);
    expect(await persistedLineCount("run-live")).toBe(2);
  });

  /*
  FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
  This case asserted 2 rows for all three terminal statuses. That was written before RUFU-783 made
  `completed` the status a HEALTHY run closes with, and it is now the wrong truth: a completed run is owed
  its own boundary tail, while `failed` and `terminated` - the watchdog, `startRun`'s safety net and an
  operator cancel - are owed nothing and must freeze at once. Amended, not weakened: the post-boundary
  emission is 30 cycles for every status and every one of them still ends frozen.
  */
  it("freezes at once on failed and terminated, and at the named budget on completed", async () => {
    for (const status of ["completed", "failed", "terminated"] as const) {
      const runId = `run-${status}`;
      const expected = status === "completed" ? 2 + RUN_LOG_TERMINAL_TAIL_ROWS : 2;
      await store.saveRun(runRecord(runId));
      await appendCycles(runId, 1);
      await store.saveRun(runRecord(runId, { status, endedAt: "2026-11-22T04:00:00.000Z" }));
      await appendCycles(runId, 30);
      expect(await persistedLineCount(runId), `${status} must fence its run log`).toBe(expected);
      await appendCycles(runId, 5);
      expect(await persistedLineCount(runId), `${status} must stay frozen`).toBe(expected);
    }
  });

  it("keeps appending for a run this process never persisted (legacy and still-active runs)", async () => {
    // Never persisted at all: the shape `agent-store-run-log-detail-spill.test.ts` writes in.
    await appendCycles("run-legacy", 2);
    expect(await persistedLineCount("run-legacy")).toBe(4);

    // Persisted active: a live run must never be fenced.
    await store.saveRun(runRecord("run-active"));
    await appendCycles("run-active", 2);
    expect(await persistedLineCount("run-active")).toBe(4);
  });

  it("warns at most once per (agent, run) however many rows the zombie emits", async () => {
    await store.saveRun(runRecord("run-once"));
    await store.saveRun(runRecord("run-once", { status: "terminated", endedAt: "2026-11-22T04:00:00.000Z" }));

    await appendCycles("run-once", 25);

    const fenceWarnings = warnSpy.mock.calls
      .map((call) => String(call[0]))
      .filter((message) => message.includes("runId=run-once") && message.includes("run-log fence"));
    expect(fenceWarnings.length).toBe(1);
  });

  it("never creates a run-log file for a terminal run that never logged anything", async () => {
    await store.saveRun(runRecord("run-silent", { status: "terminated", endedAt: "2026-11-22T04:00:00.000Z" }));

    await appendCycles("run-silent", 5);

    await expect(stat(logFile("run-silent"))).rejects.toThrow();
    expect(await store.getRunLogs(AGENT_ID, "run-silent")).toEqual([]);
  });

  /*
  FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
  This case closed the run `completed` and expected the very next row to be dropped. RUFU-783 made that
  boundary the healthy run's own tail, so the first rows after the close are now admitted by design. The
  behaviour this case guards - a dropped append resolves instead of throwing - is unchanged and is asserted
  here after the budget is spent, which is where a refusal actually happens now.
  */
  it("fences a run the store closed itself and refuses the dropped append without throwing", async () => {
    await store.saveRun(runRecord("run-selfclose"));
    await store.endHeartbeatRun("run-selfclose", "completed");

    // Spend the boundary tail first: this is what a healthy run's closing rows look like.
    await appendCycles("run-selfclose", RUN_LOG_TERMINAL_TAIL_ROWS);
    expect(await persistedLineCount("run-selfclose")).toBe(RUN_LOG_TERMINAL_TAIL_ROWS);

    await expect(store.appendRunLog(AGENT_ID, "run-selfclose", doneCycle(0)[0])).resolves.toBeUndefined();
    expect(await persistedLineCount("run-selfclose")).toBe(RUN_LOG_TERMINAL_TAIL_ROWS);
  });

  /*
  FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
  The whole point of the budget: the accepted done's own `tool_result` and closing text survive the fence
  that its acceptance armed, and nothing after them does.
  */
  it("admits the accepted done's own tail after a completed close, then hard-closes the log", async () => {
    const frames: Array<{ runId: string }> = [];
    store.on("run:log", (_agentId, runId, _entry) => frames.push({ runId }));

    await store.saveRun(runRecord("run-tail"));
    /*
    Only the `tool` row exists at the boundary: `AgentLogger.onToolStart` writes it BEFORE the tool's
    execute runs, and the execute is what accepts the done and closes the row. The paired `tool_result` is
    therefore the first row the fence has to hand back, which is exactly the pairing the run-log viewer and
    the census read.
    */
    await store.appendRunLog(AGENT_ID, "run-tail", doneCycle(0)[0]);
    const rowsAtBoundary = await persistedLineCount("run-tail");
    expect(rowsAtBoundary).toBe(1);

    // RUFU-783: the accepted done closes its own row from inside the tool execute.
    await store.endHeartbeatRun("run-tail", "completed");

    const boundaryTail: AgentLogEntry[] = [
      { timestamp: new Date().toISOString(), taskId: "", text: "fn_heartbeat_done", type: "tool_result", durationMs: 1 },
      { timestamp: new Date().toISOString(), taskId: "", text: "All quiet on this lane.", type: "text" },
    ];
    for (const entry of boundaryTail) await store.appendRunLog(AGENT_ID, "run-tail", entry);

    // The pairing the run-log viewer and the census both read is intact.
    const afterTail = await store.getRunLogs(AGENT_ID, "run-tail");
    expect(afterTail.filter((row) => row.type === "tool" && row.text === "fn_heartbeat_done")).toHaveLength(1);
    expect(afterTail.filter((row) => row.type === "tool_result" && row.text === "fn_heartbeat_done")).toHaveLength(1);
    expect(afterTail.filter((row) => row.type === "text")).toHaveLength(1);
    expect(await persistedLineCount("run-tail")).toBe(rowsAtBoundary + 2);
    const framesAfterTail = frames.length;

    // The census cycle resumes. The remaining budget lands, then the artifact is frozen for good.
    await appendCycles("run-tail", 20);
    expect(await persistedLineCount("run-tail")).toBe(rowsAtBoundary + RUN_LOG_TERMINAL_TAIL_ROWS);
    await appendCycles("run-tail", 20);
    expect(await persistedLineCount("run-tail")).toBe(rowsAtBoundary + RUN_LOG_TERMINAL_TAIL_ROWS);
    expect(frames.length).toBe(framesAfterTail + (RUN_LOG_TERMINAL_TAIL_ROWS - 2));
    expect(warnSpy.mock.calls.filter((call) => String(call[0]).includes("runId=run-tail"))).toHaveLength(1);
  });

  it("owes no tail to a run this process never closed but only proved terminal", async () => {
    // Persisted terminal by an earlier process: a fresh store learns it lazily, through one proof read.
    await store.saveRun(runRecord("run-restart", { status: "completed", endedAt: "2026-11-22T04:00:00.000Z" }));
    store.close();
    store = new AgentStore({ rootDir, asyncLayer: table.asyncLayer });

    // The first append cannot know yet, so it appends exactly as before and schedules the one proof.
    await appendCycles("run-restart", 1);
    const admitted = await persistedLineCount("run-restart");
    /*
    Rows already in flight until the single proof read lands are admitted, and "in flight" is bounded by the
    proof itself: off a resolved fake backend it lands between the two appends of one cycle, so this leg is
    1 or 2 rows. The bound this case guards is the ZERO allowance, asserted by the freeze below — a seeded
    budget would have grown the file to `admitted + RUN_LOG_TERMINAL_TAIL_ROWS`.
    */
    expect(admitted).toBeGreaterThan(0);
    expect(admitted).toBeLessThanOrEqual(2);

    // The proof resolves off the same fake backend, so one macrotask settles it.
    await new Promise((resolve) => setTimeout(resolve, 0));

    await appendCycles("run-restart", 10);
    expect(await persistedLineCount("run-restart"), "a lazily-proven runId re-registers with ZERO allowance").toBe(admitted);
  });

  it("keeps a newly started run unaffected after an earlier run was fenced", async () => {
    await store.saveRun(runRecord("run-old"));
    await store.saveRun(runRecord("run-old", { status: "terminated", endedAt: "2026-11-22T04:00:00.000Z" }));
    await appendCycles("run-old", 2);

    await store.saveRun(runRecord("run-new"));
    await appendCycles("run-new", 1);

    expect(await persistedLineCount("run-new")).toBe(2);
  });

  it("appends normally when no backend run table exists at all (bare store)", async () => {
    const bare = new AgentStore({ rootDir });
    await appendCycles("run-bare", 1);
    expect(await persistedLineCount("run-bare")).toBe(2);
    bare.close();
  });
});
