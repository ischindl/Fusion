/*
FNXC:TaskListNarrowingHonesty 2026-12-15-02:30 (RUFU-1338):
The ratchet that keeps the next fn_task_list copy honest. The shared truncation hint ("truncated to fit;
narrow with column/limit") is truthful only where the surface declares AND executes `column` and `limit`,
so every enumerated registration must declare both parameters, and a source census fails any registration
block that declares an empty parameter object while the shared hint still offers column/limit.
*/
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { TaskStore } from "@fusion/core";
import { createPlanningBoardTools } from "../../../dashboard/src/planning-board-tools.js";
import { createTaskReadTools } from "../agent-tools.js";
import { TriageProcessor } from "../triage.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const REPO_ROOT = resolve(__dirname, "../../..");

function createStore(): TaskStore {
  return {
    listTasks: vi.fn(async () => []),
    searchTasks: vi.fn(async () => []),
    getTask: vi.fn(async () => undefined),
    getSettings: vi.fn(async () => ({})),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as TaskStore;
}

type ParameterCarrier = { name: string; parameters: unknown };

function declaredKeys(parameters: unknown): string[] {
  const schema = parameters as { properties?: Record<string, unknown> };
  return Object.keys(schema.properties ?? {});
}

function paramKeysOf(tools: ParameterCarrier[], name: string): string[] {
  const tool = tools.find((entry) => entry.name === name);
  expect(tool, `surface registration for ${name}`).toBeDefined();
  return declaredKeys(tool!.parameters);
}

describe("every fn_task_list registration declares column and limit (RUFU-1338)", () => {
  it("shared heartbeat factory declares both narrowing parameters", () => {
    const tools = createTaskReadTools(createStore()) as unknown as ParameterCarrier[];
    expect(paramKeysOf(tools, "fn_task_list")).toEqual(expect.arrayContaining(["column", "limit"]));
  });

  it("triage copy declares both narrowing parameters", () => {
    const triageProcessor = new TriageProcessor(createStore() as never, "/tmp/fn-test");
    const tools = (triageProcessor as unknown as {
      createTriageTools: (opts: unknown) => ParameterCarrier[];
    }).createTriageTools({ parentTaskId: "FN-TRIAGE", allowTaskCreate: true });
    expect(paramKeysOf(tools, "fn_task_list")).toEqual(expect.arrayContaining(["column", "limit"]));
  });

  it("planning-board copy declares both narrowing parameters", () => {
    const tools = createPlanningBoardTools(createStore()) as unknown as ParameterCarrier[];
    expect(paramKeysOf(tools, "fn_task_list")).toEqual(expect.arrayContaining(["column", "limit"]));
  });

  it("pi surface still declares both narrowing parameters", () => {
    const source = readFileSync(resolve(REPO_ROOT, "cli/src/extension.ts"), "utf8");
    const window = registrationWindow(source, "fn_task_list");
    expect(window).toContain("column");
    expect(window).toContain("limit");
    expect(window).not.toMatch(/Type\.Object\(\{\}\)/);
    expect(window).not.toMatch(/properties:\s*\{\}/);
  });
});

describe("source census: no fn_task_list registration hides behind an empty parameter object", () => {
  /*
  FNXC:TaskListNarrowingHonesty 2026-12-15-02:35 (RUFU-1338):
  The census reads source text (the same readFileSync idiom as agent-task-read-tools.test.ts), because
  the failure mode it guards is authoring a NEW copy that declares an empty schema while inheriting the
  shared hint. A shared-schema reference (`parameters: taskListParams`) resolves to the schema's own
  definition block, which must itself declare both keys.
  */
  const SURFACE_FILES = [
    "cli/src/extension.ts",
    "engine/src/agent-tools.ts",
    "engine/src/triage.ts",
    "dashboard/src/planning-board-tools.ts",
  ] as const;

  it("every enumerated registration declares column and limit in source", () => {
    for (const relPath of SURFACE_FILES) {
      const source = readFileSync(resolve(REPO_ROOT, relPath), "utf8");
      expect(
        source.includes('name: "fn_task_list"'),
        `${relPath} must carry an fn_task_list registration`,
      ).toBe(true);
      const raw = registrationWindow(source, "fn_task_list");
      /* triage.ts and agent-tools.ts share ONE schema definition; resolve it from its own file, not the referencing one. */
      const agentToolsSource = readFileSync(resolve(REPO_ROOT, "engine/src/agent-tools.ts"), "utf8");
      const resolved = raw.includes("taskListParams")
        ? `${raw}\n${sharedTaskListParamsBlock(agentToolsSource)}`
        : raw;
      expect(resolved, `${relPath}: column declared`).toContain("column");
      expect(resolved, `${relPath}: limit declared`).toContain("limit");
      expect(resolved, `${relPath}: no empty typebox schema`).not.toMatch(/Type\.Object\(\{\}\)/);
      expect(resolved, `${relPath}: no empty properties object`).not.toMatch(/properties:\s*\{\}/);
    }
  });
});

/** Extracts the source window of one tool registration, spliced with the shared taskListParams block when referenced. */
function registrationWindow(source: string, toolName: string): string {
  const marker = `name: "${toolName}"`;
  const start = source.indexOf(marker);
  expect(start, `registration marker ${marker}`).toBeGreaterThanOrEqual(0);
  return source.slice(start, start + 2_500);
}

/** The `export const taskListParams = Type.Object({ ... });` definition block from agent-tools.ts. */
function sharedTaskListParamsBlock(agentToolsSource: string): string {
  const start = agentToolsSource.indexOf("export const taskListParams");
  expect(start, "taskListParams definition").toBeGreaterThanOrEqual(0);
  const end = agentToolsSource.indexOf("\n});", start);
  expect(end, "taskListParams definition end").toBeGreaterThan(start);
  return agentToolsSource.slice(start, end + 4);
}