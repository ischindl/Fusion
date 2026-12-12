import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

function makeConstructibleMock<T extends (...args: any[]) => unknown>(impl?: T) {
  const mock = vi.fn(function () {});
  const originalMockImplementation = mock.mockImplementation.bind(mock);
  const originalMockImplementationOnce = mock.mockImplementationOnce.bind(mock);
  const wrap = (nextImpl: T) => function (this: unknown, ...args: Parameters<T>) {
    return nextImpl(...args);
  };
  mock.mockImplementation = ((nextImpl: T) => originalMockImplementation(wrap(nextImpl))) as typeof mock.mockImplementation;
  mock.mockImplementationOnce = ((nextImpl: T) => originalMockImplementationOnce(wrap(nextImpl))) as typeof mock.mockImplementationOnce;
  if (impl) {
    mock.mockImplementation(impl);
  }
  return mock;
}

const {
  mockListBackups,
  mockRestoreBackup,
  mockGetSettings,
  mockRunMemoryBackupCommand,
  mockResolveProject,
  mockMeasureMemoryStorageHealth,
} = vi.hoisted(() => ({
  mockListBackups: vi.fn(),
  mockRestoreBackup: vi.fn(),
  mockGetSettings: vi.fn(),
  mockRunMemoryBackupCommand: vi.fn(),
  mockResolveProject: vi.fn(),
  mockMeasureMemoryStorageHealth: vi.fn(),
}));

/*
FNXC:MemoryBackupShape 2026-12-12-06:40 (RUFU-1162, AC10):
The `--list` arm now also prints the three-question memory health readout, sourced from the engine
module. The mock keeps this CLI test off the engine's real module graph (the same discipline the
@fusion/core mock above already applies), and each test shapes the health record it needs.
*/
vi.mock("@fusion/engine", () => ({
  measureMemoryStorageHealth: mockMeasureMemoryStorageHealth,
}));

vi.mock("@fusion/core", () => ({
  TaskStore: makeConstructibleMock(() => ({
    init: vi.fn().mockResolvedValue(undefined),
    getSettings: mockGetSettings,
    fusionDir: "/cwd/.fusion",
  })),
  createMemoryBackupManager: vi.fn(() => ({
    listBackups: mockListBackups,
    restoreBackup: mockRestoreBackup,
  })),
  runMemoryBackupCommand: mockRunMemoryBackupCommand,
  isSqliteLockError: (error: unknown) => /database is locked/i.test(error instanceof Error ? error.message : String(error)),
}));

vi.mock("../../project-context.js", () => ({
  resolveProject: mockResolveProject,
  closeProjectStore: vi.fn(async (context: { store: { close?: () => Promise<void> } }) => {
    try {
      await context.store.close?.();
    } catch {
      // best-effort, mirrors production closeProjectStore
    }
  }),
  asLocalProjectContext: vi.fn((store: unknown) => ({
    projectId: process.cwd(),
    projectPath: process.cwd(),
    projectName: "current-project",
    isRegistered: false,
    store,
  })),
}));

import { runMemoryBackupCreate, runMemoryBackupList, runMemoryBackupRestore } from "../memory-backup.js";
import type { MemoryStorageHealth } from "@fusion/engine";

/*
FNXC:MemoryBackupShape 2026-12-12-06:40 (RUFU-1162, AC10):
A health record shaped for the CLI reader: one file at the write ceiling, one managed snapshot, one
UNMANAGED copy, and a measurable volume. Only the fields the printed block reads need to be realistic.
*/
function defaultHealth(): MemoryStorageHealth {
  return {
    rootDir: "/projects/demo",
    snapshotRoot: "/projects/demo/.fusion/backups/memory",
    files: [
      {
        scope: "project",
        path: "/projects/demo/.fusion/memory/MEMORY.md",
        bytes: 49_152,
        budgetBytes: 32_768,
        budgetPercent: 150,
        writeDecision: {
          accepted: false,
          refusal: "file-over-ceiling",
          currentBytes: 49_152,
          incomingBytes: 1,
          resultingBytes: 49_153,
          budgetBytes: 32_768,
          ceilingBytes: 49_152,
          convergenceTargetBytes: 24_576,
          budgetPercent: 150,
        },
        headroomBytes: 0,
        writeRefusable: true,
      },
    ],
    retentionSets: [
      { name: "memory-2026-12-01-000000", entryCount: 3, bytes: 100, managed: true },
      { name: "/projects/demo/.fusion/scratch/agent-memory-pruned-2026-11-27", entryCount: 850, bytes: 1_600_000_000, managed: false },
    ],
    unmanagedCopies: [],
    unmanagedScanTruncated: false,
    freeBytes: 120_000_000_000,
    retainedBytes: 100,
    retainedCount: 1,
    overByteCeiling: false,
    retentionMaxBytes: 1_073_741_824,
  };
}

describe("memory-backup commands", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    exitSpy = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
      throw new Error(`process.exit:${code ?? 0}`);
    });

    mockGetSettings.mockResolvedValue({ memoryBackupSchedule: "0 3 * * *" });
    mockRunMemoryBackupCommand.mockResolvedValue({ success: true, output: "memory backup created" });
    mockListBackups.mockResolvedValue([]);
    mockRestoreBackup.mockResolvedValue(undefined);
    mockMeasureMemoryStorageHealth.mockResolvedValue(defaultHealth());
    mockResolveProject.mockResolvedValue({
      store: { getSettings: mockGetSettings, fusionDir: "/projects/demo/.fusion" },
    });
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it("create path succeeds", async () => {
    await expect(runMemoryBackupCreate({ projectName: "demo", scope: "agents" })).rejects.toThrow("process.exit:0");
    expect(mockRunMemoryBackupCommand).toHaveBeenCalledWith(
      "/projects/demo/.fusion",
      expect.objectContaining({ memoryBackupScope: "agents" }),
    );
  });

  it("list path renders entries", async () => {
    mockListBackups.mockResolvedValue([
      { filename: "memory-2026-01-01-000000", createdAt: new Date().toISOString(), size: 100, scope: "all", entryCount: 3 },
    ]);
    await runMemoryBackupList("demo");
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Found 1 memory backup"));
  });

  /*
  FNXC:MemoryBackupShape 2026-12-12-06:40 (RUFU-1162, AC10):
  ONE readout answers all three questions - working size vs budget, write-ceiling distance, per-set
  volume including unmanaged copies - and it prints on BOTH the populated and the empty path, because
  the empty path is exactly when an unmanaged 1.6 GB copy exists while the managed set does not.
  */
  it("list path prints the three-part health readout when snapshots exist", async () => {
    mockListBackups.mockResolvedValue([
      { filename: "memory-2026-01-01-000000", createdAt: new Date().toISOString(), size: 100, scope: "all", entryCount: 3 },
    ]);
    await runMemoryBackupList("demo");
    const lines = logSpy.mock.calls.map((call) => String(call[0]));
    // Question (a) + (b): working size vs budget AND the write-ceiling distance.
    expect(lines.some((line) => line.includes("150%") && line.includes("32 KB budget"))).toBe(true);
    expect(lines.some((line) => line.includes("UNWRITABLE for appends"))).toBe(true);
    // Question (c): per-set count and bytes, managed AND unmanaged.
    expect(lines.some((line) => line.includes("snapshot memory-2026-12-01-000000"))).toBe(true);
    expect(lines.some((line) => line.includes("UNMANAGED") && line.includes("agent-memory-pruned"))).toBe(true);
    // The volume answer and the existing lines both survive.
    expect(lines.some((line) => line.includes("free space on the volume"))).toBe(true);
    expect(lines.some((line) => line.includes("Total:"))).toBe(true);
  });

  it("list path prints the health readout even with zero snapshots", async () => {
    mockListBackups.mockResolvedValue([]);
    await runMemoryBackupList("demo");
    const lines = logSpy.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes("No memory backups found."))).toBe(true);
    // The empty path is the case AC10 exists for: the readout must still answer all three questions.
    expect(lines.some((line) => line.includes("Memory health"))).toBe(true);
    expect(lines.some((line) => line.includes("150%"))).toBe(true);
    expect(lines.some((line) => line.includes("UNMANAGED") && line.includes("agent-memory-pruned"))).toBe(true);
  });

  it("restore path calls manager", async () => {
    await runMemoryBackupRestore("memory-2026-01-01-000000", "demo");
    expect(mockRestoreBackup).toHaveBeenCalledWith("memory-2026-01-01-000000", { overwrite: true });
  });

  it("create path fails on invalid schedule", async () => {
    mockRunMemoryBackupCommand.mockResolvedValue({ success: false, output: "Invalid memory backup schedule: bad" });
    await expect(runMemoryBackupCreate({ projectName: "demo" })).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith("Invalid memory backup schedule: bad");
  });
});
