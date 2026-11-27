import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { postgresSchema, TaskStore } from "@fusion/core";
import { createTaskStoreForTest, pgDescribe, type PgTestHarness } from "../../../core/src/__test-utils__/pg-test-harness.js";
import { createServer } from "../server.js";
import { get } from "../test-request.js";

pgDescribe("GET /api/agents/:id/prompt-sizes integration", () => {
  let harness: PgTestHarness;
  let store: TaskStore;
  let agentId: string;

  beforeEach(async () => {
    // FNXC:PostgresCutover 2026-07-16-06:30: route integration fixtures use
    // the canonical PG harness because TaskStore no longer supports SQLite.
    harness = await createTaskStoreForTest();
    // FNXC:PostgresCutover 2026-07-16-06:30: AgentStore persists agent runs
    // by project, so bind the isolated harness layer before seeding telemetry.
    (harness.layer as { projectId?: string }).projectId = "prompt-sizes-project";
    store = harness.store;

    agentId = "agent-prompt-sizes";
    const projectId = harness.layer.projectId!;
    await harness.layer.db.insert(postgresSchema.project.agents).values({
      projectId,
      id: agentId,
      name: "Prompt Sizes Agent",
      role: "executor",
      state: "active",
      createdAt: "2026-05-17T12:00:00.000Z",
      updatedAt: "2026-05-17T12:00:00.000Z",
      data: {},
    });
    await harness.layer.db.insert(postgresSchema.project.agentRuns).values({
      projectId,
      id: "run-prompt-size-1",
      agentId,
      startedAt: "2026-05-17T12:00:00.000Z",
      endedAt: "2026-05-17T12:00:01.000Z",
      status: "completed",
      data: {
        id: "run-prompt-size-1",
        agentId,
        startedAt: "2026-05-17T12:00:00.000Z",
        endedAt: "2026-05-17T12:00:01.000Z",
        status: "completed",
        systemPrompt: "sys prompt",
        executionPrompt: "execute now",
      },
    });
  });

  afterEach(async () => {
    await harness.teardown();
  });

  it("returns prompt-size rows derived from startedAt and run JSON", async () => {
    const app = createServer(store);
    const okRes = await get(app, `/api/agents/${agentId}/prompt-sizes`);
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual([
      {
        runId: "run-prompt-size-1",
        createdAt: "2026-05-17T12:00:00.000Z",
        systemChars: "sys prompt".length,
        execChars: "execute now".length,
        totalChars: "sys prompt".length + "execute now".length,
      },
    ]);
  });

  /*
  FNXC:HeartbeatIdlePromptObservability 2026-11-27-16:34 (RUFU-737):
  THE IDLE POPULATION MUST STOP REPORTING ITSELF AS FREE.

  Every number this route shows is `COALESCE(length(data->>'systemPrompt'), 0) +
  COALESCE(length(data->>'executionPrompt'), 0)`. Before RUFU-737 the heartbeat's `idle_preflight_noop`
  run row carried neither field, so the one wake type the operator was told had become cheap was drawn at
  `0` chars — a measurement of nothing, sitting in the same chart (and the same mean) as the agent's real
  briefings, and making the card's "median idle pulse under 5k chars" acceptance uncomputable.

  The row seeded below is the shape `HeartbeatMonitor` now persists for that tick: the two prompt fields
  hold the exact bytes the compact turn sent, which is what makes the route's `COALESCE(..., 0)` arm stop
  firing for it. This is the assertion that kills the `0` reading for good: it is not about the route
  changing (it did not), it is about the row the engine finally writes into the fields the route reads.
  */
  it("reports a real, non-zero size for an idle_preflight_noop run instead of 0", async () => {
    const idleSystemPrompt = [
      "You are one turn in a scheduled heartbeat. You have no tools and no board dump.",
      "Answer exactly one line, one word:",
    ].join("\n");
    const idleExecutionPrompt = "## Session Context\nShould I act on any of these this tick? Offered task ids (1): FN-900";
    const projectId = harness.layer.projectId!;

    await harness.layer.db.insert(postgresSchema.project.agentRuns).values({
      projectId,
      id: "run-idle-preflight-noop",
      agentId,
      // Newest first, so it also proves the idle row is not being shadowed out of the default window.
      startedAt: "2026-05-17T13:00:00.000Z",
      endedAt: "2026-05-17T13:00:01.000Z",
      status: "completed",
      data: {
        id: "run-idle-preflight-noop",
        agentId,
        startedAt: "2026-05-17T13:00:00.000Z",
        endedAt: "2026-05-17T13:00:01.000Z",
        status: "completed",
        resultJson: { reason: "idle_preflight_noop", toolCallCount: 0, heartbeatDoneAccepted: true },
        systemPrompt: idleSystemPrompt,
        executionPrompt: idleExecutionPrompt,
      },
    });

    const app = createServer(store);
    const res = await get(app, `/api/agents/${agentId}/prompt-sizes`);
    expect(res.status).toBe(200);

    const points = res.body as Array<{ runId: string; systemChars: number; execChars: number; totalChars: number }>;
    const idlePoint = points.find((point) => point.runId === "run-idle-preflight-noop");
    expect(idlePoint).toBeDefined();
    // The whole defect was this value being 0 for a turn that sent bytes.
    expect(idlePoint!.totalChars).toBeGreaterThan(0);
    expect(idlePoint!.systemChars).toBe(idleSystemPrompt.length);
    expect(idlePoint!.execChars).toBe(idleExecutionPrompt.length);
    expect(idlePoint!.totalChars).toBe(idleSystemPrompt.length + idleExecutionPrompt.length);
    // The idle turn is small and stays small on the chart — it is not silently scaled to a briefing.
    expect(idlePoint!.totalChars).toBeLessThan(5_000);
    // The full-path row is still there beside it, unchanged, so the two wake types stay distinguishable.
    expect(points.map((point) => point.runId)).toEqual(["run-idle-preflight-noop", "run-prompt-size-1"]);
  });
});
