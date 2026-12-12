import { mkdtemp, mkdir, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MemoryBackupManager,
  runMemoryBackupCommand,
} from "../memory-backup.js";
import {
  MEMORY_BACKUP_REFUSAL_TOKEN,
  MemoryBackupCapacityRefusalError,
} from "../memory-backup-capacity.js";
import type { TempFsStatfsLike } from "../../temp-fs-diagnostics.js";

/*
 * FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
 * These cases own the targeted-snapshot shape (AC2), the preflight-before-any-copying refusal
 * (AC4), and the `skipped-already-covered` create path (AC1 at the CLI/cron surface). Big byte
 * figures use SPARSE files (`truncate`), never real 1.6 GB fixtures: `stat` reports the size, the
 * disk pays nothing, and the standing rule against slow tests holds.
 */

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "fusion-memory-targeted-"));
  tempDirs.push(root);
  await mkdir(join(root, ".fusion", "memory"), { recursive: true });
  await writeFile(join(root, ".fusion", "memory", "MEMORY.md"), "# Project Memory\n\n## Entry\nBody.\n");
  for (const agent of ["agent-a", "agent-b"]) {
    await mkdir(join(root, ".fusion", "agent-memory", agent), { recursive: true });
    await writeFile(
      join(root, ".fusion", "agent-memory", agent, "MEMORY.md"),
      `# ${agent}\n\n## Entry\nBody.\n`,
    );
  }
  return root;
}

/** Creates a file whose `stat` size is `bytes` without writing the bytes (sparse on ext4/tmpfs). */
async function writeSparse(path: string, bytes: number): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  const handle = await open(path, "w");
  try {
    await handle.truncate(Math.round(bytes));
  } finally {
    await handle.close();
  }
}

function manager(root: string, options?: ConstructorParameters<typeof MemoryBackupManager>[1]): MemoryBackupManager {
  return new MemoryBackupManager(join(root, ".fusion"), options);
}

function okStatfs(freeBytes: number): (path: string) => TempFsStatfsLike {
  return () => ({ bsize: 4096, bavail: Math.floor(freeBytes / 4096), frsize: 4096, bfree: Math.floor(freeBytes / 4096) });
}

async function backupEntries(root: string): Promise<string[]> {
  const dir = join(root, ".fusion", "backups", "memory");
  if (!existsSync(dir)) return [];
  return (await readdir(dir)).sort();
}

describe("targeted snapshots (AC2)", () => {
  it("holds ONLY the requested file: no project/ dir, no sibling agent dir", async () => {
    const root = await makeProject();
    const mgr = manager(root, { statfs: okStatfs(100 * 1024 * 1024 * 1024) });
    const agentPath = join(root, ".fusion", "agent-memory", "agent-a", "MEMORY.md");

    const info = await mgr.createTargetedBackup([
      { sourcePath: agentPath, snapshotRelPath: "agents/agent-a/MEMORY.md" },
    ]);

    expect(existsSync(join(info.path, "project"))).toBe(false);
    expect(existsSync(join(info.path, "agents", "agent-b"))).toBe(false);
    expect(existsSync(join(info.path, "agents", "agent-a", "MEMORY.md"))).toBe(true);
    const copied = await readFile(join(info.path, "agents", "agent-a", "MEMORY.md"), "utf8");
    expect(copied).toBe(await readFile(agentPath, "utf8"));
  });

  it("stages through the RUFU-1301 lifecycle: a completed create leaves no .tmp behind", async () => {
    const root = await makeProject();
    const mgr = manager(root, { statfs: okStatfs(100 * 1024 * 1024 * 1024) });
    await mgr.createTargetedBackup([
      { sourcePath: join(root, ".fusion", "memory", "MEMORY.md"), snapshotRelPath: "project/MEMORY.md" },
    ]);
    const entries = await backupEntries(root);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatch(/^memory-\d{4}-\d{2}-\d{2}-\d{6}$/);
  });

  it("refuses an empty file list", async () => {
    const root = await makeProject();
    await expect(manager(root).createTargetedBackup([])).rejects.toThrow(/at least one file/);
  });
});

describe("per-file coverage proof (AC2)", () => {
  it("covers a file only when the snapshot holds it byte-identically", async () => {
    const root = await makeProject();
    const mgr = manager(root, { statfs: okStatfs(100 * 1024 * 1024 * 1024) });
    const agentPath = join(root, ".fusion", "agent-memory", "agent-a", "MEMORY.md");
    const content = await readFile(agentPath);

    const info = await mgr.createTargetedBackup([
      { sourcePath: agentPath, snapshotRelPath: "agents/agent-a/MEMORY.md" },
    ]);

    // Same bytes at the same relative path: covered.
    const covered = await mgr.findCoveringSnapshot([
      { relPath: "agents/agent-a/MEMORY.md", content },
    ]);
    expect(covered?.filename).toBe(info.filename);

    // Different bytes: NOT covered.
    const altered = await mgr.findCoveringSnapshot([
      { relPath: "agents/agent-a/MEMORY.md", content: Buffer.from("different bytes\n") },
    ]);
    expect(altered).toBeNull();

    // Path absent from the snapshot: NOT covered.
    const absent = await mgr.findCoveringSnapshot([
      { relPath: "agents/agent-b/MEMORY.md", content },
    ]);
    expect(absent).toBeNull();

    // An empty probe list is never vacuously covered.
    expect(await mgr.findCoveringSnapshot([])).toBeNull();
  });

  it("the scope lie fails: a snapshot holding project/ and agents/ dirs but not the requested file covers nothing", async () => {
    const root = await makeProject();
    const mgr = manager(root, { statfs: okStatfs(100 * 1024 * 1024 * 1024) });
    // Hand-seed a snapshot whose directories EXIST (so `buildInfo` would read scope "all") but
    // which holds none of the requested files.
    const snapshotDir = join(root, ".fusion", "backups", "memory", "memory-2026-12-01-000000");
    await mkdir(join(snapshotDir, "project"), { recursive: true });
    await mkdir(join(snapshotDir, "agents", "agent-a"), { recursive: true });
    await writeFile(join(snapshotDir, "project", "OTHER.md"), "not the requested file\n");

    const covered = await mgr.findCoveringSnapshot([
      { relPath: "project/MEMORY.md", content: Buffer.from("# Project Memory\n\n## Entry\nBody.\n") },
    ]);
    expect(covered).toBeNull();
  });

  it("two snapshots matching the digests: the newest wins", async () => {
    const root = await makeProject();
    const mgr = manager(root, { statfs: okStatfs(100 * 1024 * 1024 * 1024) });
    const content = Buffer.from("identical\n");
    for (const name of ["memory-2026-12-01-000000", "memory-2026-12-02-000000"]) {
      await mkdir(join(root, ".fusion", "backups", "memory", name, "project"), { recursive: true });
      await writeFile(join(root, ".fusion", "backups", "memory", name, "project", "MEMORY.md"), content);
    }
    const covered = await mgr.findCoveringSnapshot([{ relPath: "project/MEMORY.md", content }]);
    expect(covered?.filename).toBe("memory-2026-12-02-000000");
  });
});

describe("preflight before any copying (AC4)", () => {
  it("refuses a targeted create with insufficient-free-space and writes nothing", async () => {
    const root = await makeProject();
    const mgr = manager(root, { statfs: okStatfs(64 * 1024 * 1024) }); // 64 MiB < 512 MiB reserve
    const agentPath = join(root, ".fusion", "agent-memory", "agent-a", "MEMORY.md");

    await expect(
      mgr.createTargetedBackup([{ sourcePath: agentPath, snapshotRelPath: "agents/agent-a/MEMORY.md" }]),
    ).rejects.toMatchObject({
      name: "MemoryBackupCapacityRefusalError",
      reason: "insufficient-free-space",
    });

    const entries = await backupEntries(root);
    expect(entries).toHaveLength(0);
    expect(entries.some((entry) => entry.endsWith(".tmp"))).toBe(false);
  });

  it("refuses when statfs cannot measure, rather than passing", async () => {
    const root = await makeProject();
    const mgr = manager(root, {
      statfs: () => {
        throw new Error("statfs unsupported");
      },
    });
    await expect(
      mgr.createTargetedBackup([
        { sourcePath: join(root, ".fusion", "memory", "MEMORY.md"), snapshotRelPath: "project/MEMORY.md" },
      ]),
    ).rejects.toMatchObject({ reason: "statfs-unavailable" });
    expect(await backupEntries(root)).toHaveLength(0);
  });

  it("refuses a whole-tree create whose incoming copy alone exceeds the byte ceiling", async () => {
    const root = await makeProject();
    // A 1.6 GB sparse source file: the historical whole-tree copy shape. The incoming copy alone
    // exceeds MEMORY_BACKUP_RETENTION_MAX_BYTES, so no eviction can bound the set and the create
    // refuses with the named token instead of copying anyway.
    await writeSparse(join(root, ".fusion", "memory", "HUGE.md"), 1.6 * 1024 * 1024 * 1024);
    const mgr = manager(root, { statfs: okStatfs(100 * 1024 * 1024 * 1024) });

    const error = await mgr.createBackup().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MemoryBackupCapacityRefusalError);
    expect((error as MemoryBackupCapacityRefusalError).reason).toBe("retention-over-bytes");
    expect((error as Error).message).toContain(MEMORY_BACKUP_REFUSAL_TOKEN);
    expect(await backupEntries(root)).toHaveLength(0);
  });

  it("refuses via runMemoryBackupCommand with the token in the output (the automation-visible shape)", async () => {
    const root = await makeProject();
    await writeSparse(join(root, ".fusion", "memory", "HUGE.md"), 1.6 * 1024 * 1024 * 1024);
    const result = await runMemoryBackupCommand(
      join(root, ".fusion"),
      {},
      { statfs: okStatfs(100 * 1024 * 1024 * 1024) },
    );
    expect(result.success).toBe(false);
    expect(result.output).toContain(MEMORY_BACKUP_REFUSAL_TOKEN);
    expect(result.output).toContain("retention-over-bytes");
  });
});

describe("createBackupIfChanged / skipped-already-covered (AC1 at the CLI surface)", () => {
  it("creates nothing and reports skipped-already-covered when the newest snapshot covers every file", async () => {
    const root = await makeProject();
    const mgr = manager(root, { statfs: okStatfs(100 * 1024 * 1024 * 1024) });
    const first = await mgr.createBackup();
    const entriesAfterFirst = await backupEntries(root);

    const outcome = await mgr.createBackupIfChanged();
    expect(outcome.created).toBe(false);
    expect(outcome.skippedReason).toBe("skipped-already-covered");
    expect(outcome.coveringSnapshot).toBe(first.filename);
    expect(outcome.coveredFiles).toBe(3);
    // No second directory: the pass wrote nothing.
    expect(await backupEntries(root)).toEqual(entriesAfterFirst);
  });

  it("creates a snapshot when any file changed", async () => {
    const root = await makeProject();
    const mgr = manager(root, { statfs: okStatfs(100 * 1024 * 1024 * 1024) });
    await mgr.createBackup();
    await writeFile(join(root, ".fusion", "memory", "MEMORY.md"), "# Project Memory\n\n## Entry\nChanged.\n");

    const outcome = await mgr.createBackupIfChanged();
    expect(outcome.created).toBe(true);
    expect(outcome.backup).toBeDefined();
    expect((await backupEntries(root))).toHaveLength(2);
  });

  it("runMemoryBackupCommand reports the skip and the retained-set summary", async () => {
    const root = await makeProject();
    const fusionDir = join(root, ".fusion");
    const first = await runMemoryBackupCommand(fusionDir, {}, { statfs: okStatfs(100 * 1024 * 1024 * 1024) });
    expect(first.success).toBe(true);
    expect(first.output).toContain("Memory backup created:");
    expect(first.output).toContain("Retained set:");

    const second = await runMemoryBackupCommand(fusionDir, {}, { statfs: okStatfs(100 * 1024 * 1024 * 1024) });
    expect(second.success).toBe(true);
    expect(second.output).toContain("skipped-already-covered");
    expect(second.backupPath).toBeUndefined();
  });
});
