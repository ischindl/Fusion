// @vitest-environment node
/*
FNXC:MergeProgressRead 2026-12-05-12:07 (RUFU-1341):
Route contract for the read-only merge-progress surface. The case that makes this a symptom test
rather than a route smoke test is the last one: a store whose audit read throws must answer
`availability: "audit-store-unavailable"`, because a 200 with empty phases is the exact body a card
that never merged produces — the outage and the idle card would be the same render.
*/
import express from "express";
import { describe, expect, it, vi } from "vitest";
import type { RunAuditEvent, Task, TaskStore } from "@fusion/core";
import { createApiRoutes } from "../../routes.js";
import { request as REQUEST } from "../../test-request.js";

function auditRow(overrides: Partial<RunAuditEvent> & { mutationType: RunAuditEvent["mutationType"]; timestamp: string }): RunAuditEvent {
  return {
    id: `row-${Math.random().toString(36).slice(2)}`,
    taskId: "RUFU-1104",
    agentId: "merger",
    runId: "merge-RUFU-1104",
    domain: "git",
    target: "main",
    metadata: {},
    ...overrides,
  };
}

/** RUFU-1104 mid-merge: two tip rebuilds, the second newer than the newest verdict. */
const ROWS: RunAuditEvent[] = [
  auditRow({ mutationType: "mergeQueue:enqueue", timestamp: "2026-12-04T12:00:00.000Z", domain: "database", metadata: { enqueuedAt: "2026-12-04T12:00:00.000Z" } }),
  auditRow({ mutationType: "merge:ai-clean-room", timestamp: "2026-12-04T12:10:00.000Z", metadata: { tipSha: "9999cccc" } }),
  auditRow({ mutationType: "merge:ai-review-verdict", timestamp: "2026-12-04T12:30:00.000Z", metadata: { squashSha: "candidate-a" } }),
  auditRow({ mutationType: "merge:ai-tip-advance-rebuild", timestamp: "2026-12-04T12:39:00.000Z", metadata: { priorTipSha: "9999cccc", liveTipSha: "1111aaaa", rebuildCount: 2 } }),
  auditRow({ mutationType: "merge:ai-review-verdict", timestamp: "2026-12-04T12:50:00.000Z", metadata: { squashSha: "candidate-b" } }),
  auditRow({ mutationType: "merge:ai-tip-advance-rebuild", timestamp: "2026-12-04T13:18:00.000Z", metadata: { priorTipSha: "1111aaaa", liveTipSha: "2222bbbb", rebuildCount: 3 } }),
];

function makeStore(options: {
  task?: Partial<Task> | null;
  rows?: RunAuditEvent[];
  auditThrows?: boolean;
}): TaskStore {
  const task = options.task === null ? null : { id: "RUFU-1104", column: "in-review", status: "merging", ...(options.task ?? {}) };
  return {
    getRootDir: vi.fn(() => process.cwd()),
    // FNXC:PluginMcpServers FN-8491: exposes the runtime-owned marker so the project-scoped
    // plugin-MCP binder short-circuits instead of reaching for getPluginStore().
    getProjectScopedPluginMcpServers: vi.fn(async () => []),
    getTask: vi.fn(async () => task),
    getRunAuditEventsAsync: vi.fn(async (filter: { mutationType?: string }) => {
      if (options.auditThrows) throw new Error("connection refused");
      const rows = options.rows ?? ROWS;
      if (filter?.mutationType === "mergeQueue:enqueue") return rows.filter((r) => r.mutationType === "mergeQueue:enqueue");
      if (filter?.mutationType === "task:merge-stale-content-review-rerouted") return [];
      return rows.filter((r) => r.mutationType !== "mergeQueue:enqueue");
    }),
  } as unknown as TaskStore;
}

function mount(store: TaskStore) {
  const app = express();
  app.use(express.json());
  app.use("/api", createApiRoutes(store));
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = (err as { statusCode?: number })?.statusCode ?? 500;
    res.status(status).json({ error: (err as Error)?.message ?? String(err) });
  });
  return app;
}

describe("GET /api/tasks/:id/merge-progress", () => {
  it("answers the phase order, durations, and rebuild count from the merge rows", async () => {
    const res = await REQUEST(mount(makeStore({})), "GET", "/api/tasks/RUFU-1104/merge-progress");

    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body.taskId).toBe("RUFU-1104");
    expect(body.availability).toBe("available");
    expect(body.windowBasis).toBe("enqueue-row");
    expect((body.phases as Array<{ phaseId: string }>).map((phase) => phase.phaseId)).toEqual([
      "queued",
      "clean-room",
      "review",
      "tip-rebuild",
    ]);
    expect(body.rebuilds).toMatchObject({ count: 2 });
    expect(body.tip).toMatchObject({ tipMovedAfterReview: true, reviewRanAgainstSha: "9999cccc", liveTipSha: "2222bbbb" });
    expect(body.landed).toBeNull();
  });

  it("404s a card that does not exist", async () => {
    const res = await REQUEST(mount(makeStore({ task: null })), "GET", "/api/tasks/NOPE-1/merge-progress");
    expect(res.status).toBe(404);
  });

  it("reports audit-store-unavailable instead of a healthy body with empty phases", async () => {
    const res = await REQUEST(mount(makeStore({ auditThrows: true })), "GET", "/api/tasks/RUFU-1104/merge-progress");
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body.availability).toBe("audit-store-unavailable");
    expect(body.phases).toEqual([]);
    // The identity of the card whose audit trail could not be read survives the failed read.
    expect(body.taskId).toBe("RUFU-1104");
  });

  it("leaves the project-level merge-advance-events route untouched", async () => {
    const store = makeStore({});
    const res = await REQUEST(mount(store), "GET", "/api/tasks/merge-advance-events");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ events: [] });
  });
});
