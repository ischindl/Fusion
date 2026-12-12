/*
FNXC:MemoryBackupShape 2026-12-12-06:40 (RUFU-1162, AC10):
One call answers the three memory-health questions at once. The intake measured that a single file size
cannot: "14 copies" is green at 1.2 GB and at 22.4 GB alike, because no branch ever asks "how many
bytes". These tests seed the count-bound-satisfied / byte-ceiling-breached shape with SPARSE files
(`truncate` reports the logical size, so a 1.2 GB fixture costs kilobytes of disk - the standing rule
against slow tests forbids a real 1.6 GB fixture).
*/
import { mkdtemp, mkdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MEMORY_BACKUP_RETENTION_MAX_BYTES } from "@fusion/core";
import {
  measureMemoryStorageHealth,
  type MemoryStorageHealth,
} from "../memory/memory-health.js";
import { MEMORY_LONG_TERM_BYTE_BUDGET, MEMORY_LONG_TERM_WRITE_CEILING_BYTES } from "../memory/memory-budget.js";

const tempDirs: string[] = [];

async function makeTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "fusion-memory-health-"));
  tempDirs.push(root);
  await mkdir(join(root, ".fusion", "memory"), { recursive: true });
  return root;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A statfs fake: 4096-byte blocks, 30M available -> ~122 GB free. */
const roomyStatfs = () => ({ bsize: 4096, frsize: 4096, bavail: 30_000_000, bfree: 30_000_000 });

/** Two snapshots whose logical bytes breach the 1 GiB ceiling while their count (2) stays under any count bound. */
async function seedBigSnapshots(root: string): Promise<string> {
  const snapRoot = join(root, ".fusion", "backups", "memory");
  for (const name of ["memory-2026-12-01-000000", "memory-2026-12-01-000001"]) {
    await mkdir(join(snapRoot, name, "project"), { recursive: true });
    await writeFile(join(snapRoot, name, "project", "MEMORY.md"), "# T\n");
    // Sparse: stat reports the logical size, the disk holds almost nothing. The file must exist
    // before truncate (fs.truncate opens it), hence the empty write first.
    await writeFile(join(snapRoot, name, "project", "padding.bin"), "");
    await truncate(join(snapRoot, name, "project", "padding.bin"), 600 * 1024 * 1024);
  }
  return snapRoot;
}

describe("measureMemoryStorageHealth answers all three questions in one call", () => {
  it("reports working size vs budget, write-ceiling distance, and per-set bytes incl. unmanaged copies", async () => {
    const root = await makeTempRoot();
    // A project file exactly AT the write ceiling: 150% of budget, unwritable for appends.
    const header = "# T\n\n";
    await writeFile(
      join(root, ".fusion", "memory", "MEMORY.md"),
      header + "a".repeat(MEMORY_LONG_TERM_WRITE_CEILING_BYTES - Buffer.byteLength(header, "utf8")),
    );
    await seedBigSnapshots(root);
    // The measured terc: a pruned-bundle copy in the scratch tree retention never sees.
    await mkdir(join(root, ".fusion", "scratch", "agent-memory-pruned-2026-11-27"), { recursive: true });
    await writeFile(
      join(root, ".fusion", "scratch", "agent-memory-pruned-2026-11-27", "BACKUP-MEMORY-20261027-235101.md"),
      "history",
    );

    const health: MemoryStorageHealth = await measureMemoryStorageHealth({ rootDir: root, statfs: roomyStatfs });

    // Question (a): working size vs the code-owned budget.
    expect(health.files).toHaveLength(1);
    const file = health.files[0];
    expect(file.scope).toBe("project");
    expect(file.bytes).toBe(MEMORY_LONG_TERM_WRITE_CEILING_BYTES);
    expect(file.budgetBytes).toBe(MEMORY_LONG_TERM_BYTE_BUDGET);
    expect(file.budgetPercent).toBe(Math.round((MEMORY_LONG_TERM_WRITE_CEILING_BYTES / MEMORY_LONG_TERM_BYTE_BUDGET) * 100));
    // Question (b): the write-ceiling distance, derived from the production predicate.
    expect(file.writeRefusable).toBe(true);
    expect(file.writeDecision.refusal).toBe("file-over-ceiling");
    expect(file.headroomBytes).toBe(0);
    // Question (c): per-set count AND bytes; the count bound is satisfied, the byte ceiling is not.
    expect(health.retainedCount).toBe(2);
    expect(health.retainedBytes).toBeGreaterThan(MEMORY_BACKUP_RETENTION_MAX_BYTES);
    expect(health.overByteCeiling).toBe(true);
    // The unmanaged scratch copy appears in the sets AND the census, by path, never deleted.
    // The bundle directory is the finding shape (the walk records a memory-named directory as one
    // capped bundle rather than descending into it).
    const unmanaged = health.unmanagedCopies.find((copy) => copy.path.includes("agent-memory-pruned-2026-11-27"));
    expect(unmanaged).toBeDefined();
    expect(unmanaged?.size).toBe("history".length);
    expect(unmanaged?.entryCount).toBe(1);
    expect(health.retentionSets.some((set) => !set.managed && set.name.includes("agent-memory-pruned"))).toBe(true);
    // The volume's free space rides the same injectable statfs.
    expect(health.freeBytes).toBe(4096 * 30_000_000);
    expect(health.snapshotRoot).toBe(join(root, ".fusion", "backups", "memory"));
  });

  it("reports the byte question honestly for small snapshots: count green AND bytes green", async () => {
    const root = await makeTempRoot();
    await writeFile(join(root, ".fusion", "memory", "MEMORY.md"), "# T\n\n## A\nsmall\n");
    const snapRoot = join(root, ".fusion", "backups", "memory");
    for (let i = 0; i < 14; i++) {
      const name = `memory-2026-11-01-0000${String(i).padStart(2, "0")}`;
      await mkdir(join(snapRoot, name, "project"), { recursive: true });
      await writeFile(join(snapRoot, name, "project", "MEMORY.md"), "# T\n");
    }
    const health = await measureMemoryStorageHealth({ rootDir: root, statfs: roomyStatfs });
    expect(health.retainedCount).toBe(14);
    expect(health.overByteCeiling).toBe(false);
    expect(health.retainedBytes).toBeLessThan(MEMORY_BACKUP_RETENTION_MAX_BYTES);
  });

  it("reports an unmeasurable statfs as null instead of a number", async () => {
    const root = await makeTempRoot();
    await writeFile(join(root, ".fusion", "memory", "MEMORY.md"), "# T\n");
    const health = await measureMemoryStorageHealth({
      rootDir: root,
      statfs: () => { throw new Error("statfs refused"); },
    });
    expect(health.freeBytes).toBeNull();
  });

  it("answers all three questions on the zero-snapshot path", async () => {
    const root = await makeTempRoot();
    const health = await measureMemoryStorageHealth({ rootDir: root, statfs: roomyStatfs });
    // No memory files, no snapshots - and still a readable answer, not a throw.
    expect(health.files).toEqual([]);
    expect(health.retentionSets).toEqual([]);
    expect(health.retainedCount).toBe(0);
    expect(health.retainedBytes).toBe(0);
    expect(health.overByteCeiling).toBe(false);
    expect(health.freeBytes).toBe(4096 * 30_000_000);
  });
});