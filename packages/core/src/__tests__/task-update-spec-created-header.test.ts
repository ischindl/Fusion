/*
FNXC:SpecHeaderOwnership 2026-12-10-23:05 (RUFU-910):
Symptom verification for the store/publish seams: a card whose row `createdAt` is
2026-11-04 must persist `**Created:** 2026-11-04` even when the submitted prompt
carries the shared lying constant 2026-11-09 the 2026-11-08 census measured
(279/788 cards mismatched, 158 future-dated, max +22 days).

Seam under test: `updateTaskUnlockedImpl` — the universal store publish path — plus
`duplicateTaskImpl`, the one re-publisher that fabricates a wrong date by
construction (parent header onto a fresh `createdAt: now` row).

Uses the fake-store-with-real-file-IO pattern of task-update-prompt-return.test.ts:
taskDir points at a fresh temp dir so PROMPT.md file I/O is real, and only the row
transaction methods are stubbed. Deliberately NOT the PG harness: the spec pins this
filename without the `.pg.test.ts` suffix, and the PG naming contract refuses a
PG-reaching file under that name.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../types.js";
import type { TaskStore } from "../store.js";
import { updateTaskUnlockedImpl } from "../task-store/task-update.js";
import { duplicateTaskImpl } from "../task-store/project-store-ops.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The shared lying constant the census found on cards created days apart. */
const LYING_HEADER = "2026-11-09";

function lyingSpecHeaderDoc(created: string, body = "Spec body."): string {
  return `# Task: RUFU-910 - Test card

**Created:** ${created}
**Size:** L

## Mission

${body}

## Steps

### Step 0: Preflight

- [ ] Read the spec

### Step 1: Implement

- [ ] Do the work
`;
}

function harness(task: Partial<Task> = {}) {
  const taskDir = mkdtempSync(join(tmpdir(), "rufu-910-spec-header-"));
  tempDirs.push(taskDir);
  const row = {
    id: "RUFU-910",
    column: "todo",
    dependencies: [],
    steps: [],
    log: [],
    status: null,
    title: "t",
    description: "d",
    // Four cards created on four different days, driven with the same lying constant,
    // must end up with four distinct truthful dates — this fixture is the single row.
    createdAt: "2026-11-04T09:00:00.000Z",
    updatedAt: "2026-11-04T09:00:00.000Z",
    ...task,
  } as unknown as Task;
  const taskCache = new Map<string, Task>();
  const store = {
    taskDir: () => taskDir,
    readTaskJson: async () => row,
    writeTaskJson: vi.fn(async () => undefined),
    atomicWriteTaskJson: vi.fn(async () => undefined),
    atomicWriteTaskJsonWithAudit: vi.fn(async () => undefined),
    syncAgentTaskLinkOnReassignment: vi.fn(async () => undefined),
    logEntry: vi.fn(async () => undefined),
    getSettings: vi.fn(async () => ({})),
    assertNoDependencyCycle: vi.fn(async () => undefined),
    getTaskWorkflowSelection: () => undefined,
    getTaskWorkflowSelectionAsync: async () => undefined,
    getWorkflowDefinition: async () => undefined,
    getDefaultWorkflowId: async () => undefined,
    emit: vi.fn(),
    isWatching: false,
    taskCache,
  } as Record<string, unknown>;
  const proxied = new Proxy(store, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      return async () => undefined;
    },
  }) as unknown as TaskStore;
  return { store: proxied, row, taskDir };
}

describe("updateTask stamps the store-owned Created header", () => {
  it("persists the row date when the submitted header lies (future-dated)", async () => {
    const { store, taskDir } = harness();
    const submitted = lyingSpecHeaderDoc(LYING_HEADER);

    const updated = await updateTaskUnlockedImpl(store, "RUFU-910", { prompt: submitted } as never);

    const expected = lyingSpecHeaderDoc("2026-11-04");
    expect(updated.prompt).toBe(expected);
    expect(await readFile(join(taskDir, "PROMPT.md"), "utf-8")).toBe(expected);
  });

  it("a second identical write is byte-identical (idempotent seam)", async () => {
    const { store, taskDir } = harness();
    const submitted = lyingSpecHeaderDoc(LYING_HEADER);

    await updateTaskUnlockedImpl(store, "RUFU-910", { prompt: submitted } as never);
    const first = await readFile(join(taskDir, "PROMPT.md"), "utf-8");
    await updateTaskUnlockedImpl(store, "RUFU-910", { prompt: submitted } as never);
    const second = await readFile(join(taskDir, "PROMPT.md"), "utf-8");

    expect(second).toBe(first);
  });

  it("repairs a past-dated header too", async () => {
    const { store, taskDir } = harness();
    const submitted = lyingSpecHeaderDoc("2026-10-29");

    await updateTaskUnlockedImpl(store, "RUFU-910", { prompt: submitted } as never);

    expect(await readFile(join(taskDir, "PROMPT.md"), "utf-8")).toContain("**Created:** 2026-11-04");
  });

  it("inserts the Created line before Size when the spec has none", async () => {
    const { store, taskDir } = harness();
    const sizeOnly = `# Task: RUFU-910 - Test card

**Size:** L

## Mission

Body.
`;

    const updated = await updateTaskUnlockedImpl(store, "RUFU-910", { prompt: sizeOnly } as never);

    expect(updated.prompt).toContain("**Created:** 2026-11-04\n**Size:** L");
  });

  it("leaves a bootstrap stub quoting Created in its description untouched", async () => {
    const { store, taskDir } = harness();
    // An imported issue body can contain `## Repro` and `**Created:** ...`; the header
    // region guard must keep the stub byte-identical so unplanned-card classification
    // (byte-exact comparison) never flips.
    const stub = `# RUFU-910: Imported issue

## Repro

**Created:** ${LYING_HEADER}
**Size:** L

steps to reproduce
`;

    const updated = await updateTaskUnlockedImpl(store, "RUFU-910", { prompt: stub } as never);

    expect(updated.prompt).toBe(stub);
    expect(await readFile(join(taskDir, "PROMPT.md"), "utf-8")).toBe(stub);
  });

  it("is a no-op for a row with unparseable createdAt", async () => {
    const { store, taskDir } = harness({ createdAt: "garbage" });
    const submitted = lyingSpecHeaderDoc(LYING_HEADER);

    await updateTaskUnlockedImpl(store, "RUFU-910", { prompt: submitted } as never);

    expect(await readFile(join(taskDir, "PROMPT.md"), "utf-8")).toContain(`**Created:** ${LYING_HEADER}`);
  });

  it("four rows born on four different days stamp four distinct truthful dates", async () => {
    // Refutes the shared-template-constant mechanism directly: the same lying body,
    // four different createdAt values, four different persisted dates.
    const birthDays = [
      "2026-11-04T08:00:00.000Z",
      "2026-11-05T12:00:00.000Z",
      "2026-11-06T23:59:59.000Z",
      "2026-11-07T02:00:00.000Z",
    ] as const;
    const persistedDates = new Set<string>();
    for (const createdAt of birthDays) {
      const { store, taskDir } = harness({ createdAt });
      await updateTaskUnlockedImpl(store, "RUFU-910", { prompt: lyingSpecHeaderDoc(LYING_HEADER) } as never);
      const onDisk = await readFile(join(taskDir, "PROMPT.md"), "utf-8");
      const match = /^\*\*Created:\*\*\s*(\d{4}-\d{2}-\d{2})$/m.exec(onDisk);
      expect(match).not.toBeNull();
      expect(match![1]).toBe(createdAt.slice(0, 10));
      persistedDates.add(match![1]);
    }
    expect(persistedDates.size).toBe(4);
  });
});

describe("duplicateTask stamps the new row's own birth date", () => {
  it("publishes the copy with its own createdAt, not the parent's header", async () => {
    const sourceDir = mkdtempSync(join(tmpdir(), "rufu-910-dup-source-"));
    tempDirs.push(sourceDir);
    const source = {
      id: "RUFU-900",
      column: "done",
      dependencies: [],
      steps: [],
      log: [],
      status: null,
      title: "Parent card",
      description: "Parent description",
      createdAt: "2026-11-04T09:00:00.000Z",
      updatedAt: "2026-11-04T09:00:00.000Z",
      prompt: lyingSpecHeaderDoc(LYING_HEADER),
    } as unknown as Task;

    const duplicateDir = mkdtempSync(join(tmpdir(), "rufu-910-dup-target-"));
    tempDirs.push(duplicateDir);

    const store = {
      getTask: async () => source,
      getTaskWorkflowSelectionAsync: async () => undefined,
      listWorkflowDefinitions: async () => [],
      materializeDefaultWorkflowSteps: async () => undefined,
      createTaskWithDistributedReservation: vi.fn(async (_input: unknown, options?: { createTaskWithId?: (id: string) => Promise<Task> }) => {
        // Mirror the real reservation seam: hand the implementation a fresh id, then
        // return whatever the id callback built.
        return options?.createTaskWithId ? options.createTaskWithId("RUFU-901") : ({} as Task);
      }),
      maybeResolveTombstonedTaskId: async () => undefined,
      assertTaskIdAvailable: async () => undefined,
      atomicCreateTaskJson: async () => undefined,
      taskDir: (id: string) => (id === "RUFU-900" ? sourceDir : duplicateDir),
      isWatching: false,
      taskCache: new Map<string, Task>(),
      emit: vi.fn(),
      invokeTaskCreatedHook: async () => undefined,
      getDefaultWorkflowId: async () => undefined,
      getWorkflowDefinition: async () => undefined,
    } as Record<string, unknown>;
    const proxied = new Proxy(store, {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        return async () => undefined;
      },
    }) as unknown as TaskStore;

    // Pre-condition: the parent PROMPT.md on disk carries the lying header.
    writeFileSync(join(sourceDir, "PROMPT.md"), lyingSpecHeaderDoc(LYING_HEADER));

    const copy = await duplicateTaskImpl(proxied, "RUFU-900");

    // The copy is a different card born today: its own date must appear, never the
    // parent's 2026-11-09. `now` is the wall clock, so assert the shape, not a literal.
    const copyPrompt = await readFile(join(duplicateDir, "PROMPT.md"), "utf-8");
    const match = /^\*\*Created:\*\*\s*(\d{4}-\d{2}-\d{2})$/m.exec(copyPrompt);
    expect(match).not.toBeNull();
    expect(match![1]).not.toBe(LYING_HEADER);
    expect(match![1]).toBe(copy.createdAt.slice(0, 10));
    expect(copy.createdAt).not.toBe(source.createdAt);
  });
});