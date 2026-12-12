import { mkdtemp, mkdir, open, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MEMORY_BACKUP_PARTIAL_MAX_AGE_MS,
  MemoryBackupManager,
} from "../memory/memory-backup.js";
import { MEMORY_BACKUP_RETENTION_MAX_BYTES } from "../memory/memory-backup-capacity.js";

/*
 * FNXC:MemorySnapshotRetention 2026-12-01-13:48 (RUFU-1301):
 * `createBackup` stages its copy at `<name>.tmp` and removes that tree only inside its own catch, so a copy
 * interrupted by a process death leaves a complete partial behind. Nothing could reclaim it: `listBackups`
 * filters entries through a regex with no `.tmp` arm and `cleanupOldBackups` deletes only what that listing
 * returns. Measured on one production project: 9 abandoned staging trees, 0.50 GB, on a filesystem with
 * 119 GB free.
 *
 * The properties these cases own are the two halves of the reclaim: debris older than the bound is removed,
 * and anything younger — a copy genuinely in flight in this or another process — is not. Every case passes
 * `nowMs` explicitly rather than waiting six hours, and every case runs under `mkdtemp` so no assertion can
 * touch a real project's `.fusion/backups/memory`.
 */

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "fusion-memory-backup-"));
  tempDirs.push(root);
  await mkdir(join(root, ".fusion", "memory"), { recursive: true });
  await writeFile(join(root, ".fusion", "memory", "MEMORY.md"), "# Project Memory\n\n## Entry\nBody.\n");
  return root;
}

/** Creates one backup-directory entry (snapshot, staging tree, or arbitrary junk) and ages it. */
async function seedEntry(root: string, name: string, ageMs: number | null, payloadBytes = 0): Promise<void> {
  const dir = join(root, ".fusion", "backups", "memory", name);
  await mkdir(join(dir, "project"), { recursive: true });
  if (payloadBytes > 0) {
    // SPARSE payload: `stat` reports the size, the disk pays nothing. The byte-bound cases below
    // need snapshots that measure hundreds of megabytes without a 1.6 GB fixture (the standing
    // rule against slow/heavy tests, reinforced by the card's own Do-Not list).
    const handle = await open(join(dir, "project", "MEMORY.md"), "w");
    try {
      await handle.truncate(payloadBytes);
    } finally {
      await handle.close();
    }
  } else {
    await writeFile(join(dir, "project", "MEMORY.md"), `seeded ${name}\n`);
  }
  if (ageMs !== null) {
    // `utimes` takes a Date, so the age is subtracted in milliseconds — the units this constant is in.
    const when = new Date(Date.now() - ageMs);
    await utimes(dir, when, when);
  }
}

function manager(root: string, retention: number): MemoryBackupManager {
  return new MemoryBackupManager(join(root, ".fusion"), { retention });
}

async function survivors(root: string): Promise<string[]> {
  return (await readdir(join(root, ".fusion", "backups", "memory"))).sort();
}

describe("MemoryBackupManager abandoned staging-tree reclaim", () => {
  it("removes a staging tree older than the bound and keeps one that is still inside it", async () => {
    const root = await makeProject();
    await seedEntry(root, "memory-2026-11-28-143840.tmp", MEMORY_BACKUP_PARTIAL_MAX_AGE_MS + 60_000);
    await seedEntry(root, "memory-2026-12-01-123621.tmp", 60_000);

    const removed = await manager(root, 14).cleanupOldBackups(Date.now());

    expect(removed).toBe(1);
    expect(await survivors(root)).toEqual(["memory-2026-12-01-123621.tmp"]);
  });

  it("treats the bound as a bound, not a suggestion", async () => {
    const root = await makeProject();
    // One minute YOUNGER than the bound: a copy that could still be running.
    await seedEntry(root, "memory-2026-11-30-011505.tmp", MEMORY_BACKUP_PARTIAL_MAX_AGE_MS - 60_000);
    const justYounger = await manager(root, 14).cleanupOldBackups(Date.now());
    expect(justYounger).toBe(0);
    expect(await survivors(root)).toEqual(["memory-2026-11-30-011505.tmp"]);

    // One minute OLDER: debris.
    await seedEntry(root, "memory-2026-11-30-011505.tmp", MEMORY_BACKUP_PARTIAL_MAX_AGE_MS + 60_000);
    const justOlder = await manager(root, 14).cleanupOldBackups(Date.now());
    expect(justOlder).toBe(1);
    expect(await survivors(root)).toEqual([]);
  });

  it("collects only the staging name shape and never a file an operator put in the directory", async () => {
    const root = await makeProject();
    const stale = MEMORY_BACKUP_PARTIAL_MAX_AGE_MS * 4;
    for (const name of ["notes.txt", "memory-junk", "memory-2026-11-01-000000.bak", "memory-2026-11-01-000000", "scratch.tmp"]) {
      await seedEntry(root, name, stale);
    }

    const removed = await manager(root, 14).cleanupOldBackups(Date.now());

    // `memory-2026-11-01-000000` is a recognized snapshot, but one snapshot is under the retention of 14,
    // so the ONLY thing this sweep may remove is the exact staging shape — and none of these is it.
    expect(removed).toBe(0);
    expect(await survivors(root)).toEqual([
      "memory-2026-11-01-000000",
      "memory-2026-11-01-000000.bak",
      "memory-junk",
      "notes.txt",
      "scratch.tmp",
    ]);
  });

  it("never empties the directory because a caller read a retention of zero", async () => {
    const root = await makeProject();
    for (const name of ["memory-2026-09-01-000000", "memory-2026-09-02-000000", "memory-2026-09-03-000000"]) {
      await seedEntry(root, name, null);
    }

    // `slice(0, length - 0)` would have been every snapshot. The newest copy is the only one a project has.
    await manager(root, 0).cleanupOldBackups(Date.now());

    expect(await survivors(root)).toEqual(["memory-2026-09-03-000000"]);
  });

  it("reports zero and does not throw when there is no backup directory yet", async () => {
    const root = await makeProject();
    await expect(manager(root, 14).cleanupOldBackups(Date.now())).resolves.toBe(0);
  });

  /*
   * FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
   * AC6's decisive case. 14 snapshots at 100 MB each satisfy the COUNT bound of 14 exactly (green
   * today, prunes nothing) while their total of 1.4 GB exceeds the 1 GiB byte ceiling. The byte arm
   * must evict oldest-first until the set fits, and the no-regression property is that the count
   * floor, the staging reclaim, and the keep>=1 guard behave exactly as RUFU-1301 landed them.
   */
  it("evicts by BYTES when the count bound alone would pass (AC6)", async () => {
    const root = await makeProject();
    const MB = 1024 * 1024;
    for (let day = 1; day <= 14; day++) {
      await seedEntry(root, `memory-2026-11-${String(day).padStart(2, "0")}-000000`, null, 100 * MB);
    }

    const removed = await manager(root, 14).cleanupOldBackups(Date.now());

    // 14 x 100 MB = 1.4 GB raw; evict oldest-first until <= 1 GiB: four copies leave, ten stay.
    expect(removed).toBe(4);
    const kept = await survivors(root);
    expect(kept).toHaveLength(10);
    // The NEWEST snapshots are the ones kept (oldest-first eviction).
    expect(kept[0]).toBe("memory-2026-11-05-000000");
    expect(kept[9]).toBe("memory-2026-11-14-000000");
    // And the bound is measured in bytes: the surviving set is under the ceiling.
    const listed = await manager(root, 14).listBackups();
    expect(listed.reduce((total, backup) => total + backup.size, 0)).toBeLessThanOrEqual(MEMORY_BACKUP_RETENTION_MAX_BYTES);
  });

  it("keeps only the newest snapshot when the byte ceiling admits a single copy", async () => {
    const root = await makeProject();
    const MB = 1024 * 1024;
    for (let day = 1; day <= 3; day++) {
      await seedEntry(root, `memory-2026-10-${String(day).padStart(2, "0")}-000000`, null, 600 * MB);
    }

    const removed = await manager(root, 14).cleanupOldBackups(Date.now());

    // 3 x 600 MB = 1.8 GB; evict oldest-first until <= 1 GiB: two leave, the newest stays.
    expect(removed).toBe(2);
    expect(await survivors(root)).toEqual(["memory-2026-10-03-000000"]);
  });

  it("never collects the newest snapshot even when a single copy exceeds the ceiling", async () => {
    const root = await makeProject();
    const GB = 1024 * 1024 * 1024;
    // One copy larger than the ceiling: the byte arm may not delete it (the keep>=1 guard survives
    // the byte arm), and the preflight refusal - not silent deletion - is the bound for this shape.
    await seedEntry(root, "memory-2026-10-01-000000", null, Math.round(1.6 * GB));

    const removed = await manager(root, 14).cleanupOldBackups(Date.now());

    expect(removed).toBe(0);
    expect(await survivors(root)).toEqual(["memory-2026-10-01-000000"]);
  });

  it("no-regression: the byte arm changes nothing for small sets under both bounds", async () => {
    const root = await makeProject();
    for (let day = 1; day <= 5; day++) {
      await seedEntry(root, `memory-2026-09-${String(day).padStart(2, "0")}-000000`, null);
    }
    const removed = await manager(root, 14).cleanupOldBackups(Date.now());
    expect(removed).toBe(0);
    expect(await survivors(root)).toHaveLength(5);
  });
});
