/*
FNXC:QueueBoostService 2026-12-18-06:45 (RUFU-1089):
Non-database invariants of the queue-rank lever, asserted on structure and behavior:

1. WRITER INVENTORY RATCHET - `boostTaskImpl` remains the only rank-minting writer, with one narrow
   shape-only repair writer for already-encoded rows. Structural scan of every production source file
   (comments stripped, tests excluded): the ONLY callers of the rank-minting writer are the exact
   delegating inventory below, no production file mints a rank literal (`queueBoost: {`) outside the
   writer module, and the repair module cannot allocate a sequence. A new rank writer or a new
   non-delegating caller fails this test loudly.
2. RANK-ORDER SOURCE - the standing read ranks from the DISPATCH order (`order: "queue"`), never
   the board's display/attention order (RUFU-526), so a display-ladder change cannot silently
   renumber a tool answer.
3. HOSTILE SINK - an absent, throwing, rejecting or hanging audit sink changes neither the boost
   outcome nor the refusal the caller sees (the FN-9175/FN-9177 behavioral pattern).
4. HONEST ABSENCE - a store without the async backend reports "not measured", never rank 1.
*/
import { describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TaskStore } from "../store.js";
import type { Task } from "../types.js";
import { applyQueueBoostAsAgent } from "../task-store/queue-boost-service.js";
import { resolveTaskQueueStanding } from "../tasks/task-queue-standing.js";

const REPO_ROOT = join(fileURLToPath(import.meta.url), "..", "..", "..", "..", "..");

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      if (entry === "__tests__") continue;
      out.push(...listSourceFiles(full));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

/** Strip /* *\/ and //-comments so the inventory asserts CODE constructs, never comments. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
}

describe("queue-rank writer inventory ratchet (RUFU-1089)", () => {
  it("boostTaskImpl is called from exactly the delegating inventory and nothing else", () => {
    const production = [
      ...listSourceFiles(join(REPO_ROOT, "packages/core/src")),
      ...listSourceFiles(join(REPO_ROOT, "packages/engine/src")),
      ...listSourceFiles(join(REPO_ROOT, "packages/dashboard/src")),
      ...listSourceFiles(join(REPO_ROOT, "packages/cli/src")),
    ];
    const callerFiles = new Map<string, number>();
    for (const file of production) {
      const code = stripComments(readFileSync(file, "utf8"));
      const hits = code.match(/boostTask\(/g)?.length ?? 0;
      if (hits > 0) callerFiles.set(file.slice(REPO_ROOT.length + 1), hits);
    }
    // The expected inventory, pinned file-for-file: the writer module itself (definition), the
    // TaskStore delegate, and the FOUR delegating callers - dashboard route, landed CLI transport,
    // auto-fall courtesy, and the shared agent-surface service. Every agent surface (extension,
    // heartbeats, chat) reaches the writer THROUGH the shared service and never names it here.
    expect(new Set(callerFiles.keys())).toEqual(new Set([
      "packages/core/src/store.ts",
      "packages/core/src/task-store/moves.ts",
      "packages/core/src/task-store/queue-boost-service.ts",
      "packages/dashboard/src/routes/register-task-workflow-routes.ts",
      "packages/cli/src/commands/task.ts",
    ]));
    // The writer definition site is single: exactly one `export async function boostTaskImpl(`.
    const writerSource = stripComments(readFileSync(join(REPO_ROOT, "packages/core/src/task-store/task-queue-order-ops.ts"), "utf8"));
    expect(writerSource.match(/export async function boostTaskImpl\(/g)).toHaveLength(1);
  });

  it("the shape-only repair writer cannot mint or re-rank a boost", () => {
    const repairSource = stripComments(readFileSync(
      join(REPO_ROOT, "packages/core/src/task-store/async/async-queue-boost-shape.ts"),
      "utf8",
    ));
    expect(repairSource).not.toContain("nextval('project.task_queue_boost_seq')");
    expect(repairSource).not.toContain("queueBoost: {");
    expect(repairSource).toContain("jsonb_typeof(queue_boost) = 'string'");
    expect(repairSource).toContain("project_id = ${projectId}");
  });

  it("no production file outside the writer module mints a rank literal", () => {
    const production = [
      ...listSourceFiles(join(REPO_ROOT, "packages/core/src")),
      ...listSourceFiles(join(REPO_ROOT, "packages/engine/src")),
      ...listSourceFiles(join(REPO_ROOT, "packages/dashboard/src")),
      ...listSourceFiles(join(REPO_ROOT, "packages/cli/src")),
    ];
    const minters: string[] = [];
    for (const file of production) {
      const code = stripComments(readFileSync(file, "utf8"));
      if (code.includes("queueBoost: {")) minters.push(file.slice(REPO_ROOT.length + 1));
    }
    // Only the writer may construct a rank object; every other touch is a read or a mapping.
    expect(minters).toEqual([]);
  });
});

function makeTask(id: string, column: string): Task {
  return {
    id,
    title: id,
    description: id,
    column,
    dependencies: [],
    createdAt: "2026-12-18T10:00:00.000Z",
    updatedAt: "2026-12-18T10:00:00.000Z",
    columnMovedAt: "2026-12-18T10:00:00.000Z",
  } as Task;
}

function fakeStore(overrides: Record<string, unknown> = {}): TaskStore {
  const task = makeTask("FN-FAKE", "todo");
  return {
    getTask: vi.fn(async () => task),
    getDefaultWorkflowId: vi.fn(async () => "builtin:coding"),
    boostTask: vi.fn(async () => ({
      ok: true as const,
      task: { ...task, queueBoost: { sequence: "1", workflowId: "builtin:coding", column: "todo", columnEntryAt: task.columnMovedAt, requestId: "req-1" } },
      boost: { sequence: "1", workflowId: "builtin:coding", column: "todo" },
      idempotent: false,
    })),
    listTaskQueuePage: vi.fn(async () => ({ tasks: [task], total: 1, hasMore: false, nextCursor: null })),
    listTasks: vi.fn(async () => [task]),
    asyncLayer: {},
    ...overrides,
  } as unknown as TaskStore;
}

describe("standing read order source and honest absence (RUFU-1089)", () => {
  it("ranks from the dispatch order, never the display/attention order", async () => {
    const store = fakeStore();
    const standing = await resolveTaskQueueStanding(store, "FN-FAKE");
    const calls = (store.listTaskQueuePage as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(1);
    for (const [options] of calls) {
      expect((options as { order: string }).order).toBe("queue");
      expect((options as { columns: string[] }).columns).toEqual(["todo"]);
    }
    expect(standing.rank?.measured).toBe(true);
    if (standing.rank?.measured) expect(standing.rank.orderBasis).toBe("dispatch");
  });

  it("a store without the async backend reports unavailable, never a rank", async () => {
    const store = fakeStore({ asyncLayer: null });
    const standing = await resolveTaskQueueStanding(store, "FN-FAKE");
    expect(standing.found).toBe(true);
    expect(standing.rank).toEqual({ measured: false, reason: "no-async-backend" });
  });

  it("a missing card measures nothing: every half is null, never a guessed shape", async () => {
    const store = fakeStore({ getTask: vi.fn(async () => undefined) });
    const standing = await resolveTaskQueueStanding(store, "FN-GONE");
    expect(standing).toMatchObject({ taskId: "FN-GONE", found: false, column: null, boost: null, rank: null, lane: null, stall: null });
  });

  it("a target absent from the scanned page window reports located:false, never a guessed rank", async () => {
    // The page holds other rows and NOT the target: the honest answer is `located: false` with the
    // scanned count, never a position inferred from a window that does not contain the card.
    const other = makeTask("FN-OTHER", "todo");
    const store = fakeStore({
      listTaskQueuePage: vi.fn(async () => ({ tasks: [other], total: 1, hasMore: false, nextCursor: null })),
    });
    const standing = await resolveTaskQueueStanding(store, "FN-FAKE");
    expect(standing.rank?.measured).toBe(true);
    if (!standing.rank?.measured) return;
    expect(standing.rank.located).toBe(false);
    expect(standing.rank.position).toBeNull();
    expect(standing.rank.aheadCount).toBeNull();
    expect(standing.rank.behindCount).toBeNull();
    expect(standing.rank.scannedCount).toBe(1);
  });
});

describe("hostile audit sink cannot change the boost outcome (RUFU-1089, FN-9177 pattern)", () => {
  const input = {
    taskId: "FN-FAKE",
    requestId: "req-hostile",
    principal: { kind: "operator" as const },
  };

  it("an absent, throwing, rejecting, or hanging sink all leave the granted result identical", async () => {
    /*
    The sink shapes drive the DIRECT bounded write lane (`recordRunAuditEvent`), which is the lane
    that fully contains rejected and never-settling sinks. The buffered drain writer
    (`recordRunAuditEventBuffered`) is a synchronous-result seam by contract; a rejected PROMISE
    handed to it is outside its shape and is not what the service emits through.
    */
    const sinks: Array<{ name: string; store: TaskStore }> = [
      { name: "absent", store: fakeStore() },
      {
        name: "throwing",
        store: fakeStore({
          recordRunAuditEvent: () => { throw new Error("sink exploded"); },
        }),
      },
      {
        name: "rejecting",
        store: fakeStore({
          recordRunAuditEvent: () => Promise.reject(new Error("sink rejected")),
        }),
      },
      {
        name: "hanging",
        store: fakeStore({
          recordRunAuditEvent: () => new Promise(() => {}),
        }),
      },
    ];
    for (const { name, store } of sinks) {
      const result = await applyQueueBoostAsAgent(store, input);
      expect(result.ok, `sink=${name}`).toBe(true);
      if (!result.ok) continue;
      expect(result.outcome, `sink=${name}`).toBe("granted");
      expect((store.boostTask as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    }
  });

  it("the same sink states leave a refused result identical too", async () => {
    const refusalStore = (sink: Record<string, unknown>) => fakeStore({
      getTask: vi.fn(async () => undefined),
      ...sink,
    });
    const states = [
      { name: "absent", sink: {} },
      { name: "throwing", sink: { recordRunAuditEvent: () => { throw new Error("sink exploded"); } } },
      { name: "rejecting", sink: { recordRunAuditEvent: () => Promise.reject(new Error("sink rejected")) } },
      { name: "hanging", sink: { recordRunAuditEvent: () => new Promise(() => {}) } },
    ];
    for (const { name, sink } of states) {
      const result = await applyQueueBoostAsAgent(refusalStore(sink) as TaskStore, input);
      expect(result.ok, `sink=${name}`).toBe(false);
      if (result.ok) continue;
      expect(result.reason, `sink=${name}`).toBe("not-found");
    }
  });
});