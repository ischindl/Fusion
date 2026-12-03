/*
FNXC:BoardHealthVerdict 2026-12-01-03:40 (RUFU-578):
`fn_board_health` exists because the agent-facing answer to "is the board moving?" was one word that
carried two meanings. These cases drive the REAL registered tool with an injected store - no PostgreSQL
boot, because the read only needs the three store methods the collector declares - and pin the two
properties that make the tool more than a rebranded `OK`: the text returned is the shared receipt with one
line per floor, and an unmeasured floor never arrives as a number.
*/
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActivityLogEntry, Task, TaskStore } from "@fusion/core";
import { createMockApi, registerExtension, requireTool, type ToolResult } from "./pg-extension-harness.js";
import { __setCachedStoreForTesting, __clearExtensionStoreBootStateForTesting, __setExtensionStoreBootFactoryForTesting, closeCachedStores } from "../extension.js";

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-578",
    description: "board health",
    title: "Board health",
    column: "in-progress",
    priority: "normal",
    dependencies: [],
    steps: [],
    currentStep: 0,
    paused: false,
    status: undefined,
    blockedBy: "",
    overlapBlockedBy: "",
    log: [],
    createdAt: minutesAgo(200),
    updatedAt: minutesAgo(200),
    ...overrides,
  } as Task;
}

function moveRow(id: string, timestamp: string): ActivityLogEntry {
  return { id, timestamp, type: "task:moved", taskId: "RUFU-578", details: "moved" };
}

const RESOLVED_VOCABULARY = [
  { id: "WF-1", name: "wf", description: "", kind: "workflow", ir: { version: "v2", id: "wf", nodes: [], edges: [], columns: [] } },
] as never;

function fakeStore(params: {
  tasks?: Task[];
  activityRows?: ActivityLogEntry[];
  vocabulary?: "resolved" | "absent";
}): TaskStore {
  const store = {
    listTasks: async () => params.tasks ?? [],
    /* The store's own read semantics: newest-first, and `since` is strictly older-than. */
    getActivityLog: async (options: { limit?: number; since?: string; type?: string }) => {
      let rows = (params.activityRows ?? [])
        .slice()
        .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
      if (options.type) rows = rows.filter((row) => row.type === options.type);
      if (options.since) {
        const since = Date.parse(options.since);
        rows = rows.filter((row) => Date.parse(row.timestamp) < since);
      }
      return rows.slice(0, options.limit ?? rows.length);
    },
    ...(params.vocabulary === "absent"
      ? {}
      : { listWorkflowDefinitions: async () => RESOLVED_VOCABULARY }),
  };
  return store as unknown as TaskStore;
}

async function callTool(toolName: string, params: Record<string, unknown>, store: TaskStore): Promise<ToolResult> {
  const root = await mkdtemp(join(tmpdir(), "rufu578-cli-"));
  await mkdir(join(root, ".fusion"), { recursive: true });
  __setCachedStoreForTesting(root, store);
  try {
    const api = createMockApi();
    registerExtension(api);
    const tool = requireTool(api, toolName);
    return await tool.execute("call", params, undefined, undefined, { cwd: root });
  } finally {
    await closeCachedStores();
    await rm(root, { recursive: true, force: true });
  }
}

function textOf(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

const LIVE_BOARD = [makeTask({ id: "RUFU-578", column: "in-progress" })];
const MOVES_INSIDE = [moveRow("m1", minutesAgo(6)), moveRow("m2", minutesAgo(15))];
const MOVES_OUTSIDE = MOVES_INSIDE.map((row) => ({ ...row, timestamp: minutesAgo(120) }));

afterEach(async () => {
  await closeCachedStores();
});

describe("fn_board_health", () => {
  it("registers with the verdict vocabulary in its description and an optional window", () => {
    const api = createMockApi();
    registerExtension(api);
    const tool = requireTool(api, "fn_board_health");

    expect(tool.name).toBe("fn_board_health");
    expect(tool.description).toContain("ACTION DUE");
    expect(tool.description).toContain("BOARD MOVING");
    expect(tool.description).toContain("BOARD QUIET");
    expect(tool.description).toContain("BOARD UNKNOWN");
    /* The word that meant two things is refused as a verdict, and the description says so. */
    expect(tool.description).toContain("never reported as OK");
  });

  it("returns the full receipt naming every floor when the board moved", async () => {
    const result = await callTool("fn_board_health", {}, fakeStore({ tasks: LIVE_BOARD, activityRows: MOVES_INSIDE }));
    const text = textOf(result);

    expect(text).toContain("BOARD MOVING");
    for (const label of ["moves/30m", "review_depth", "red_in_review", "stall_parked", "live_exec"]) {
      expect(text).toContain(label);
    }
    expect(result.details).toMatchObject({ verdict: "BOARD MOVING", breachedFloors: [] });
  });

  it("reports ACTION DUE rather than a pass when a board holding live work moved nothing", async () => {
    const result = await callTool("fn_board_health", {}, fakeStore({ tasks: LIVE_BOARD, activityRows: MOVES_OUTSIDE }));

    expect(textOf(result)).toContain("ACTION DUE");
    expect(textOf(result)).not.toMatch(/\bOK\b/);
    expect(result.details).toMatchObject({ verdict: "ACTION DUE", breachedFloors: ["movement"] });
  });

  it("hands an unmeasured floor back as unmeasured, never as a number", async () => {
    const result = await callTool(
      "fn_board_health",
      {},
      fakeStore({ tasks: LIVE_BOARD, activityRows: MOVES_INSIDE, vocabulary: "absent" }),
    );
    const text = textOf(result);

    expect(text).toContain("BOARD UNKNOWN");
    expect(text).toContain("unmeasured");
    expect(text).toContain("NOT CHECKED (lane-vocabulary-degraded)");
    const floors = (result.details as { floors: Array<{ value: number | null; floor: string }> }).floors;
    expect(floors.find((floor) => floor.floor === "reviewDepth")?.value).toBeNull();
  });

  it("moves the movement window with window_minutes and refuses a nonsense one", async () => {
    const narrow = await callTool(
      "fn_board_health",
      { window_minutes: 2 },
      fakeStore({ tasks: LIVE_BOARD, activityRows: MOVES_INSIDE }),
    );
    expect(narrow.details).toMatchObject({ verdict: "ACTION DUE", windowMs: 120_000 });

    const invalid = await callTool("fn_board_health", { window_minutes: 0 }, fakeStore({ tasks: LIVE_BOARD }));
    expect(invalid.isError).toBe(true);
    expect(textOf(invalid)).toContain("window_minutes");
  });

  it("answers an unreadable store with BOARD UNKNOWN instead of an exception or a pass", async () => {
    const store = {
      listTasks: async () => { throw new Error("store unreachable"); },
      getActivityLog: async () => { throw new Error("store unreachable"); },
      listWorkflowDefinitions: async () => { throw new Error("store unreachable"); },
    } as unknown as TaskStore;

    const result = await callTool("fn_board_health", {}, store);
    expect(textOf(result)).toContain("BOARD UNKNOWN");
    expect(result.details).toMatchObject({ verdict: "BOARD UNKNOWN" });
  });

  /*
  FNXC:ErrorCauseChain 2026-12-02-06:55 (RUFU-947, review finding F1):
  `fn_board_health` landed on `main` (RUFU-578) AFTER RUFU-947 had enumerated the file's raw `error.message`
  renders, and its unreadable-read verdict was one of them: the one surface whose job is to explain why the
  board could not be read quoted Drizzle's SQL shell as its reason, while the page RUFU-947 added to
  `docs/diagnostics.md` claimed the helper covered every render site. An injected store cannot reach that
  catch - the collector swallows a per-floor read failure into an unmeasured floor - so this case makes the
  store impossible to start instead, which is the failure the catch actually guards. `reason: "read-failed"`
  is the discriminator proving the catch ran: the unmeasured-floor shape carries no `reason` key at all.
  */
  it("names the driver cause when the store cannot be started, and still refuses to guess a verdict", async () => {
    const cause = "permission denied for schema project";
    const statement = 'select "id", "column" from "project"."tasks" where "project_id" = $1 params: proj_9326d74a133b421a';
    const root = await mkdtemp(join(tmpdir(), "fusion-board-health-boot-"));
    await mkdir(join(root, ".fusion"), { recursive: true });
    __clearExtensionStoreBootStateForTesting();
    __setExtensionStoreBootFactoryForTesting((async () => {
      throw new Error(`Failed query: ${statement}`, { cause: new Error(cause) });
    }) as never);

    try {
      const api = createMockApi();
      registerExtension(api);
      const result = (await requireTool(api, "fn_board_health")
        .execute("call", {}, undefined, undefined, { cwd: root })) as ToolResult;
      const text = textOf(result);

      expect(result.details).toMatchObject({ verdict: "BOARD UNKNOWN", reason: "read-failed" });
      expect(text).toContain("BOARD UNKNOWN");
      expect(text).toContain(cause);
      const shellAt = text.indexOf("Failed query:");
      expect(shellAt).toBeGreaterThan(text.indexOf(cause));
    } finally {
      __setExtensionStoreBootFactoryForTesting(undefined);
      __clearExtensionStoreBootStateForTesting();
      await closeCachedStores();
      await rm(root, { recursive: true, force: true });
    }
  });
});
