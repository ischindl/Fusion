/**
 * RUFU-910 — the planning lane must stop authoring the `**Created:**` spec header.
 *
 * FNXC:SpecCreatedHeader 2026-12-10-23:17:
 * Measured board census: 158 of the board's PROMPT.md headers are dated into the future and 279 of
 * 788 disagree with their own task row's `createdAt`, with the same wrong constant reappearing on
 * cards created days apart. The fix gives the planner the store's truthful per-card value (in the
 * user turn, never the serialized system prompt — RUFU-267 byte-stability) and stamps the header
 * again at every planning-lane publish boundary so an invented value cannot survive to the final
 * bytes. These are behavioral assertions on the exported prompt builder and the real finalizer,
 * not source-text scans.
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Settings,
  type Task,
  type TaskDetail,
  type TaskStore,
} from "@fusion/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { planLog } from "../logger.js";
import { buildSpecificationPrompt, TriageProcessor } from "../triage.js";

const PROMPT_PATH = ".fusion/tasks/FN-910/PROMPT.md";

/** The planner-authored spec, carrying a CREATED header the planner invented. */
const LYING_PLAN = [
  "# Task: FN-910 - Header stamp test",
  "",
  "**Created:** 2099-01-01",
  "**Size:** M",
  "",
  "## Mission",
  "",
  "Implement the approved scope.",
  "",
  "## Steps",
  "",
  "### Step 0: Implement",
  "- [ ] Do the work",
  "",
].join("\n");

function taskFixture(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-910",
    title: "Header stamp test",
    description: "Stamp the Created header from the store",
    column: "triage",
    status: "planning",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-11-04T09:00:00.000Z",
    updatedAt: "2026-11-04T09:00:00.000Z",
    ...overrides,
  } as Task;
}

function storeFixture(task: Task, settings: Partial<Settings> = {}): TaskStore {
  const store: Record<string, unknown> = {
    listTasks: vi.fn().mockResolvedValue([]),
    getTask: vi.fn(async (id: string) => id === task.id ? task : undefined),
    getSettings: vi.fn().mockResolvedValue({
      planApprovalMode: "auto-approve-all",
      requirePlanApproval: false,
      ...settings,
    } as Settings),
    parseDependenciesFromPrompt: vi.fn().mockResolvedValue([]),
    parseStepsFromPrompt: vi.fn().mockResolvedValue([]),
    parseFileScopeFromPrompt: vi.fn().mockResolvedValue([]),
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => {
      for (const [key, value] of Object.entries(patch)) {
        (task as unknown as Record<string, unknown>)[key] = value === null ? undefined : value;
      }
      return task;
    }),
    updateTaskAtomic: vi.fn(async (_id: string, patch: Partial<Task> | ((live: Task) => Partial<Task> | null)) => {
      const next = typeof patch === "function" ? patch(task) : patch;
      if (next) {
        for (const [key, value] of Object.entries(next)) {
          (task as unknown as Record<string, unknown>)[key] = value === null ? undefined : value;
        }
      }
      return task;
    }),
    moveTask: vi.fn(),
    moveTaskIf: vi.fn(async (_id: string, column: string, predicate: (live: Task) => boolean) => {
      if (!predicate(task)) return { moved: false, task };
      task.column = column;
      task.status = undefined;
      return { moved: true, task };
    }),
    withTaskLock: vi.fn(async (_id: string, fn: () => Promise<unknown>) => fn()),
    readTaskForMove: vi.fn(async (id: string) => id === task.id ? task : undefined),
    logEntry: vi.fn(async (_id: string, action: string, outcome?: string) => {
      task.log.push({ timestamp: new Date().toISOString(), action, outcome });
    }),
    recordActivity: vi.fn().mockResolvedValue(undefined),
    getTaskWorkflowSelection: vi.fn().mockReturnValue({ workflowId: "builtin:coding", stepIds: [] }),
    on: vi.fn(),
    off: vi.fn(),
  };
  return store as unknown as TaskStore;
}

describe("buildSpecificationPrompt hands the planner the store's Created value", () => {
  it("states the card's UTC creation date in the Task block, not a model guess", () => {
    const task = taskFixture({ createdAt: "2026-11-04T23:30:00.000Z" }) as TaskDetail;
    const prompt = buildSpecificationPrompt(task, PROMPT_PATH, {} as Settings);

    expect(prompt).toContain("**Created (store, UTC date, copy verbatim):** 2026-11-04");
  });

  it("uses the UTC date even when the local calendar would disagree", () => {
    // 2026-11-08T23:59:59Z is still 2026-11-08 in UTC; no local-timezone conversion may leak in.
    const task = taskFixture({ createdAt: "2026-11-08T23:59:59.000Z" }) as TaskDetail;
    const prompt = buildSpecificationPrompt(task, PROMPT_PATH, {} as Settings);

    expect(prompt).toContain("**Created (store, UTC date, copy verbatim):** 2026-11-08");
    expect(prompt).not.toContain("2026-11-09");
  });

  it("never formats the date inside a system-prompt-shaped surface", () => {
    // The per-card value rides the user-turn Task block only; the builder output IS the request.
    const task = taskFixture() as TaskDetail;
    const prompt = buildSpecificationPrompt(task, PROMPT_PATH, {} as Settings);

    expect(prompt).toContain("## Task");
    expect(prompt.indexOf("**Created (store, UTC date, copy verbatim):**")).toBeGreaterThan(prompt.indexOf("## Task"));
  });

  it("falls back to an explicit marker when createdAt is absent, never inventing a date", () => {
    const task = taskFixture({ createdAt: undefined } as Partial<Task>) as TaskDetail;
    const prompt = buildSpecificationPrompt(task, PROMPT_PATH, {} as Settings);

    expect(prompt).toContain("(unknown — do not invent a Created date; the store will stamp it)");
    expect(prompt).not.toMatch(/\*\*Created \(store, UTC date, copy verbatim\):\*\* \d{4}-\d{2}-\d{2}/);
  });

  it("tells a revision turn to copy the header, not inherit the previous document's value", () => {
    const task = taskFixture() as TaskDetail;
    const prompt = buildSpecificationPrompt(
      task,
      PROMPT_PATH,
      {} as Settings,
      undefined,
      LYING_PLAN,
      "Tighten the validation step",
    );

    expect(prompt).toContain("## Revision Instructions");
    expect(prompt).toContain("Header metadata is store-owned");
    expect(prompt).toContain("never inherit the previous document's value");
  });
});

describe("finalizeApprovedTask stamps the Created header from the store", () => {
  let rootDir = "";

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "fusion-rufu-910-spec-created-"));
    await mkdir(join(rootDir, ".fusion", "tasks", "FN-910"), { recursive: true });
    await writeFile(join(rootDir, ".fusion", "tasks", "FN-910", "PROMPT.md"), LYING_PLAN);
    vi.spyOn(planLog, "log").mockImplementation(() => {});
    vi.spyOn(planLog, "warn").mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(rootDir, { recursive: true, force: true });
  });

  it("replaces a planner-invented future date with the card's store date", async () => {
    const task = taskFixture();
    const store = storeFixture(task);

    await (new TriageProcessor(store, rootDir) as unknown as {
      finalizeApprovedTask(task: Task, prompt: string, settings: Settings): Promise<unknown>;
    }).finalizeApprovedTask(task, LYING_PLAN, {
      planApprovalMode: "auto-approve-all",
      requirePlanApproval: false,
    } as Settings);

    const onDisk = await readFile(join(rootDir, ".fusion", "tasks", "FN-910", "PROMPT.md"), "utf8");
    expect(onDisk).toContain("**Created:** 2026-11-04");
    expect(onDisk).not.toContain("2099-01-01");
  });

  it("produces four distinct truthful headers for four cards created on four days from one lying body", async () => {
    const createdAts = [
      "2026-11-04T09:00:00.000Z",
      "2026-11-05T09:00:00.000Z",
      "2026-11-06T09:00:00.000Z",
      "2026-11-07T09:00:00.000Z",
    ];
    const headers = new Set<string>();

    for (const createdAt of createdAts) {
      const dir = await mkdtemp(join(tmpdir(), "fusion-rufu-910-multi-"));
      try {
        await mkdir(join(dir, ".fusion", "tasks", "FN-910"), { recursive: true });
        await writeFile(join(dir, ".fusion", "tasks", "FN-910", "PROMPT.md"), LYING_PLAN);
        const task = taskFixture({ createdAt });
        const store = storeFixture(task);

        await (new TriageProcessor(store, dir) as unknown as {
          finalizeApprovedTask(task: Task, prompt: string, settings: Settings): Promise<unknown>;
        }).finalizeApprovedTask(task, LYING_PLAN, {
          planApprovalMode: "auto-approve-all",
          requirePlanApproval: false,
        } as Settings);

        const onDisk = await readFile(join(dir, ".fusion", "tasks", "FN-910", "PROMPT.md"), "utf8");
        const match = onDisk.match(/\*\*Created:\*\* (\d{4}-\d{2}-\d{2})/);
        expect(match, `expected a Created header for ${createdAt}`).not.toBeNull();
        expect(match?.[1]).toBe(createdAt.slice(0, 10));
        headers.add(match?.[1] ?? "");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    expect(headers.size).toBe(4);
  });

  it("is byte-stable: finalizing the same body twice keeps the same header", async () => {
    const task = taskFixture();
    const store = storeFixture(task);
    const settings = {
      planApprovalMode: "auto-approve-all",
      requirePlanApproval: false,
    } as Settings;
    const processor = new TriageProcessor(store, rootDir) as unknown as {
      finalizeApprovedTask(task: Task, prompt: string, settings: Settings): Promise<unknown>;
    };

    await processor.finalizeApprovedTask(task, LYING_PLAN, settings);
    const first = await readFile(join(rootDir, ".fusion", "tasks", "FN-910", "PROMPT.md"), "utf8");

    // Re-drive the same body through the stamp path: the header must not drift or duplicate.
    const task2 = taskFixture();
    const store2 = storeFixture(task2);
    const processor2 = new TriageProcessor(store2, rootDir) as unknown as {
      finalizeApprovedTask(task: Task, prompt: string, settings: Settings): Promise<unknown>;
    };
    await processor2.finalizeApprovedTask(task2, first, settings);
    const second = await readFile(join(rootDir, ".fusion", "tasks", "FN-910", "PROMPT.md"), "utf8");

    expect(second).toBe(first);
    expect(second.match(/\*\*Created:\*\*/g)?.length).toBe(1);
  });
});