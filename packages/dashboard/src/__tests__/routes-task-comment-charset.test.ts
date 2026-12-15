// @vitest-environment node
/*
FNXC:StoredTextCharset 2026-12-15-15:15 (RUFU-1098):
HTTP-layer refusal contract for the dashboard comment/steer routes. A contaminated write is refused at
the store seam and answered here as a clean 400 via the existing bad-request helper - a 500 is a
defect. The throw precedes triggerCommentWakeForAssignedAgent, so a refused write produces no
task:comment-delivery row with outcome "delivered" and wakes nobody (asserted through the fake store's
deliverTaskComment spy). Surface enumeration: POST comment, PATCH comment rewrite, POST steer - the
three HTTP doors an operator or agent reaches; the CLI pair is pinned in
packages/cli/src/__tests__/task-comment-charset.test.ts and the store seam itself in the core pg suite.
*/
import express from "express";
import type { TaskStore } from "@fusion/core";
import { afterEach, describe, expect, it, vi } from "vitest";

const { createApiRoutes } = await import("../routes.js");
const { request: performRequest } = await import("../test-request.js");
const { StoredTextCharsetError } = await import("@fusion/core");

const OFFENDER_TEXT = "cursor repaired reading cit + \u4F9D + or";

function refusalError(surface: string): StoredTextCharsetError {
  return new StoredTextCharsetError(surface, "comment", [
    { index: 30, codePoint: "U+4F9D", script: "Han" },
  ]);
}

function createStore() {
  const deliverTaskComment = vi.fn(async () => ({ delivered: true }));
  const store = {
    getRootDir: vi.fn(() => "/tmp/fusion-charset-route-root"),
    getSettings: vi.fn().mockResolvedValue({}),
    getSettingsFast: vi.fn().mockResolvedValue({}),
    getProject: vi.fn().mockResolvedValue(null),
    getPluginStore: vi.fn(() => ({ init: () => Promise.resolve(), loadAllPlugins: () => Promise.resolve(), listPlugins: () => [] })),
    getProjectScopedPluginMcpServers: vi.fn().mockResolvedValue([]),
    on: vi.fn(),
    off: vi.fn(),
    deliverTaskComment,
    addTaskComment: vi.fn(async () => {
      throw refusalError("task-comment-text");
    }),
    updateTaskComment: vi.fn(async () => {
      throw refusalError("task-comment-update-text");
    }),
    addSteeringComment: vi.fn(async () => {
      throw refusalError("task-steering-text");
    }),
  };
  return { store: store as unknown as TaskStore & { deliverTaskComment: ReturnType<typeof vi.fn> }, deliverTaskComment };
}

function createApp(store: TaskStore) {
  const app = express();
  app.use(express.json());
  app.use("/api", createApiRoutes(store));
  return app;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dashboard comment/steer routes refuse contaminated text (RUFU-1098)", () => {
  it("POST /tasks/:id/comments answers 400, never 500, and wakes nobody", async () => {
    const { store, deliverTaskComment } = createStore();
    const res = await performRequest(
      createApp(store),
      "POST",
      "/api/tasks/RUFU-1098/comments",
      JSON.stringify({ text: OFFENDER_TEXT, author: "user" }),
      { "Content-Type": "application/json" },
    );
    expect(res.status).toBe(400);
    const message = JSON.stringify(res.body);
    expect(message).toContain("Stored text rejected");
    expect(message).toContain("U+4F9D");
    // The raw offending character never travels in the HTTP body either.
    expect(message).not.toContain("\u4F9D");
    // The refusal precedes the delivery seam: no comment-delivery row, no wake.
    expect(deliverTaskComment).not.toHaveBeenCalled();
  });

  it("PATCH /tasks/:id/comments/:commentId answers 400 (a rewrite is still new authored text)", async () => {
    const { store, deliverTaskComment } = createStore();
    const res = await performRequest(
      createApp(store),
      "PATCH",
      "/api/tasks/RUFU-1098/comments/c-1",
      JSON.stringify({ text: OFFENDER_TEXT }),
      { "Content-Type": "application/json" },
    );
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("U+4F9D");
    expect(deliverTaskComment).not.toHaveBeenCalled();
  });

  it("POST /tasks/:id/steer answers 400, never 500", async () => {
    const { store, deliverTaskComment } = createStore();
    const res = await performRequest(
      createApp(store),
      "POST",
      "/api/tasks/RUFU-1098/steer",
      JSON.stringify({ text: OFFENDER_TEXT }),
      { "Content-Type": "application/json" },
    );
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("Stored text rejected");
    expect(deliverTaskComment).not.toHaveBeenCalled();
  });

  it("a clean comment still passes the route (positive control)", async () => {
    const { store } = createStore();
    (store as unknown as { addTaskComment: ReturnType<typeof vi.fn> }).addTaskComment = vi.fn(async (id: string, text: string) => ({
      id,
      column: "todo",
      comments: [{ id: "c-1", text, author: "user", createdAt: new Date().toISOString() }],
    }));
    const res = await performRequest(
      createApp(store),
      "POST",
      "/api/tasks/RUFU-1098/comments",
      JSON.stringify({ text: "A clean comment.", author: "user" }),
      { "Content-Type": "application/json" },
    );
    expect(res.status).toBe(200);
  });
});