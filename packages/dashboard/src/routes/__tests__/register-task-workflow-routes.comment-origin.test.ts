// @vitest-environment node
/*
FNXC:CommentOrigin 2026-12-20-18:30 (RUFU-1269):

The board routes are the authenticated human surface the closure gate trusts, so the origin they stamp
must be a FACT of the route, not a value the request body can choose. These tests prove the two halves
of that contract on BOTH write routes (/comments and /steer):

(a) a POST that stores a comment causes the store to be called with origin "board-http";
(b) a POST whose body carries "origin": "operator-terminal" still stores "board-http" — the body value
    is inert, so a token holder cannot mint operator-terminal provenance through the board either.

The author string is deliberately NOT asserted here: it is display metadata whose meaning belongs to
RUFU-920/RUFU-1105. What this file pins is only the origin argument the route passes.
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { TaskStore } from "@fusion/core";
import express from "express";
import { createApiRoutes } from "../../routes.js";
import { request as REQUEST } from "../../test-request.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const COMMENT_TEXT = "please re-run the failing migration test before merging";

function buildStore() {
  let task: Record<string, unknown> = {
    id: "FN-001",
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    comments: [],
    steeringComments: [],
  };

  const appendComment = (field: "comments" | "steeringComments", text: string, author: string) => {
    task = {
      ...task,
      [field]: [{ id: "cmt-1", text, author, createdAt: "2026-12-20T10:00:00.000Z" }],
    };
    return task;
  };

  const store = {
    getRootDir: vi.fn(() => process.cwd()),
    getFusionDir: vi.fn(() => fusionDir),
    getAsyncLayer: vi.fn(() => undefined),
    getProjectScopedPluginMcpServers: vi.fn(async () => []),
    getSettings: vi.fn(async () => ({})),
    getTask: vi.fn(async () => task),
    listTasks: vi.fn(async () => [task]),
    getTaskWorkflowSelection: vi.fn(() => undefined),
    getTaskWorkflowSelectionAsync: vi.fn(async () => undefined),
    getWorkflowDefinition: vi.fn(async () => null),
    getAgentLogs: vi.fn(async () => []),
    getActivePrEntityBySource: vi.fn(async () => null),
    addTaskComment: vi.fn(async (_id: string, text: string, author: string) =>
      appendComment("comments", text, author)),
    addSteeringComment: vi.fn(async (_id: string, text: string, author: string) =>
      appendComment("steeringComments", text, author)),
    updateTask: vi.fn(async () => task),
    updateStep: vi.fn(async () => task),
    moveTask: vi.fn(async () => task),
    logEntry: vi.fn(async () => task),
    recordRunAuditEvent: vi.fn(async () => ({ id: "audit-1" })),
  } as unknown as TaskStore;

  return { store };
}

let fusionDir: string;

beforeEach(() => {
  fusionDir = mkdtempSync(join(tmpdir(), "rufu1269-origin-"));
});

afterEach(() => {
  rmSync(fusionDir, { recursive: true, force: true });
});

async function post(store: TaskStore, path: string, body: unknown = {}) {
  const app = express();
  app.use(express.json());
  app.use("/api", createApiRoutes(store));
  return REQUEST(app, "POST", `/api/tasks/FN-001${path}`, JSON.stringify(body), {
    "content-type": "application/json",
  });
}

describe("the board routes stamp their own origin and ignore a body-supplied one", () => {
  it("the comment route stores origin board-http", async () => {
    const ctx = buildStore();

    const res = await post(ctx.store, "/comments", { text: COMMENT_TEXT });

    expect(res.status).toBe(200);
    expect(ctx.store.addTaskComment).toHaveBeenCalledWith(
      "FN-001",
      COMMENT_TEXT,
      expect.any(String),
      undefined,
      "board-http",
    );
  });

  it("the comment route ignores an origin key in the request body", async () => {
    const ctx = buildStore();

    const res = await post(ctx.store, "/comments", { text: COMMENT_TEXT, origin: "operator-terminal" });

    expect(res.status).toBe(200);
    expect(ctx.store.addTaskComment).toHaveBeenCalledWith(
      "FN-001",
      COMMENT_TEXT,
      expect.any(String),
      undefined,
      "board-http",
    );
  });

  it("the steer route stores origin board-http", async () => {
    const ctx = buildStore();

    const res = await post(ctx.store, "/steer", { text: COMMENT_TEXT });

    expect(res.status).toBe(200);
    expect(ctx.store.addSteeringComment).toHaveBeenCalledWith(
      "FN-001",
      COMMENT_TEXT,
      expect.any(String),
      undefined,
      undefined,
      "board-http",
    );
  });

  it("the steer route ignores an origin key in the request body", async () => {
    const ctx = buildStore();

    const res = await post(ctx.store, "/steer", { text: COMMENT_TEXT, origin: "operator-terminal" });

    expect(res.status).toBe(200);
    expect(ctx.store.addSteeringComment).toHaveBeenCalledWith(
      "FN-001",
      COMMENT_TEXT,
      expect.any(String),
      undefined,
      undefined,
      "board-http",
    );
  });
});
