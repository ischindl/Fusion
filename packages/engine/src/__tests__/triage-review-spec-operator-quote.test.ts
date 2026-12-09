/*
FNXC:FileScopeOperatorQuote 2026-12-09-20:25 (RUFU-846):
Triage's deterministic validator is the second of the two publication gates the reported
rejection came from (measured on RUFU-342: "PROMPT.md cannot be published as generated
(section-duplicate \"file-scope\")" on a raw spec whose operator body quoted a `## File Scope`
heading). The validator resolves the card's own operator body through the same chain hygiene
uses and hands it to inspectPromptDocument as proof, so the raw planner artifact publishes;
without proof (no body, mismatching body, unreadable task row) the refusal stays exactly as it
was, because an unprovable region must never legalize a genuine splice.
*/
import { describe, it, expect, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { TaskStore, TaskDetail, Settings } from "@fusion/core";
import { TriageProcessor } from "../triage.js";

vi.mock("@fusion/core", async (importOriginal) => {
  const { createEngineCoreMock } = await import("../test/mockCore.js");
  return createEngineCoreMock(() => importOriginal<typeof import("@fusion/core")>(), {
    resolveAgentPrompt: vi.fn().mockReturnValue(null),
  });
});

function createMockStore(overrides: Partial<TaskStore> = {}): TaskStore {
  return {
    getTask: vi.fn(),
    listTasks: vi.fn().mockResolvedValue([]),
    createTask: vi.fn(),
    moveTask: vi.fn(),
    updateTask: vi.fn().mockResolvedValue(undefined),
    deleteTask: vi.fn(),
    mergeTask: vi.fn(),
    getSettings: vi.fn().mockResolvedValue({
      maxConcurrent: 2,
      maxWorktrees: 4,
      pollIntervalMs: 10000,
      groupOverlappingFiles: false,
      autoMerge: true,
    } as Settings),
    updateSettings: vi.fn(),
    logEntry: vi.fn().mockResolvedValue(undefined),
    appendAgentLog: vi.fn().mockResolvedValue(undefined),
    getAgentLogs: vi.fn().mockResolvedValue([]),
    addSteeringComment: vi.fn(),
    parseDependenciesFromPrompt: vi.fn().mockResolvedValue([]),
    parseStepsFromPrompt: vi.fn().mockResolvedValue([]),
    parseFileScopeFromPrompt: vi.fn().mockResolvedValue([]),
    on: vi.fn(),
    emit: vi.fn(),
    ...overrides,
  } as unknown as TaskStore;
}

const OPERATOR_BODY = [
  "Fix the contamination base ref resolution.",
  "The earlier plan mirrored below declared these entries and the write was refused:",
  "",
  "## File Scope",
  "",
  "- `origin/main`",
  "- `main`",
  "- `resolveContaminationBaseRef`",
].join("\n");

const RAW_SPEC = [
  "# Task: RUFU-846 fixture",
  "",
  "## Original Description",
  "",
  OPERATOR_BODY,
  "",
  "## What This Delivers",
  "",
  "Plans publish normally.",
  "",
  "## File Scope",
  "",
  "- `packages/core/src/tasks/file-scope-classification.ts`",
  "",
  "## Steps",
  "",
  "### Step 0: Preflight",
  "",
  "- [ ] Read this file",
  "",
].join("\n");

function taskDetail(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: "FN-5112",
    description: "Test task",
    column: "triage",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    prompt: "# Task\n",
    attachments: [],
    comments: [],
    ...overrides,
  };
}

describe("triage deterministic validation for an operator-quoted File Scope heading", () => {
  it("publishes the raw artifact when the card's description proves the quoted region", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "fusion-triage-rufu-846-"));
    try {
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue(taskDetail({ description: OPERATOR_BODY })),
      });
      const processor = new TriageProcessor(store, rootDir);
      const failure = await (processor as any).validateGeneratedPrompt("FN-5112", RAW_SPEC);
      expect(failure).toBeNull();
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("keeps the section-duplicate refusal when the body cannot prove the region", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "fusion-triage-rufu-846-unproven-"));
    try {
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue(taskDetail({ description: "a completely different request" })),
      });
      const processor = new TriageProcessor(store, rootDir);
      const failure = await (processor as any).validateGeneratedPrompt("FN-5112", RAW_SPEC);
      expect(failure).toContain("section-duplicate");
      expect(failure).toContain("file-scope");
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("keeps the refusal when the task row cannot be read (proof degrades, it never widens)", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "fusion-triage-rufu-846-unreadable-"));
    try {
      const store = createMockStore({
        getTask: vi.fn().mockRejectedValue(new Error("store unavailable")),
      });
      const processor = new TriageProcessor(store, rootDir);
      const failure = await (processor as any).validateGeneratedPrompt("FN-5112", RAW_SPEC);
      expect(failure).toContain("section-duplicate");
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("never legalizes a genuine duplicate spliced below the real section, even with proof", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "fusion-triage-rufu-846-splice-"));
    try {
      const store = createMockStore({
        getTask: vi.fn().mockResolvedValue(taskDetail({ description: OPERATOR_BODY })),
      });
      const processor = new TriageProcessor(store, rootDir);
      const spliced = `${RAW_SPEC}\n## File Scope\n\n- packages/engine/src/triage.ts\n`;
      const failure = await (processor as any).validateGeneratedPrompt("FN-5112", spliced);
      expect(failure).toContain("section-duplicate");
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});