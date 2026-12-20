import { afterAll, afterEach, beforeAll, beforeEach, it, expect, vi } from "vitest";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";

/*
FNXC:CommentOrigin 2026-12-20-17:11 (RUFU-1269):
These are store-seam cases, not route tests. The legacy no-origin write keeps its old JSON shape,
while a supplied origin is persisted on both the unified comment and its steering projection.
*/

const pgTest = pgDescribe;

pgTest("TaskStore comment origin persistence (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({ prefix: "fusion_comment_origin" });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  it("omits origin for a legacy write", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "legacy comment origin" });
    const updated = await store.addTaskComment(task.id, "legacy", "agent");

    expect(updated.comments).toHaveLength(1);
    expect(updated.comments![0]).not.toHaveProperty("origin");
  });

  it("coerces a supplied origin at the store seam", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "supplied comment origin" });
    const updated = await store.addTaskComment(task.id, "operator", "agent", undefined, "operator-terminal");
    expect(updated.comments![0].origin).toBe("operator-terminal");

    const coerced = await store.addTaskComment(task.id, "hostile", "agent", undefined, "not-an-origin" as never);
    expect(coerced.comments![1].origin).toBe("unknown");
  });

  it("accepts origin through the unified comment options and audits the same value", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "unified comment origin" });
    const auditWrite = vi.spyOn(store, "atomicWriteTaskJsonWithAudit");
    const updated = await store.addComment(
      task.id,
      "unified",
      "agent",
      { origin: "agent-session" },
      { runId: "comment-origin-run", agentId: "comment-origin-agent" },
    );

    expect(updated.comments![0].origin).toBe("agent-session");
    const auditCall = auditWrite.mock.calls.find((call) => call[2]?.mutationType === "task:comment");
    expect(auditCall?.[2]?.metadata).toMatchObject({
      author: "agent",
      source: null,
      externalId: null,
      origin: "agent-session",
    });
  });

  it("persists steering origin on both comment projections", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "steering comment origin" });
    const updated = await store.addSteeringComment(task.id, "steer", "agent", undefined, undefined, "board-http");

    expect(updated.comments![0].origin).toBe("board-http");
    expect(updated.steeringComments![0].origin).toBe("board-http");
  });
});
