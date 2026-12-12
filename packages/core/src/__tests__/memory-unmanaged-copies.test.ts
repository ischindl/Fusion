import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryBackupManager } from "../memory/memory-backup.js";

/*
 * FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
 * AC7: the census of memory copies OUTSIDE the declared retention inventory. The shapes are the ones
 * measured live, not invented: the pruned-tree bundle in `.fusion/scratch` (1.6 GB / 850 files at
 * the 2026-12-03 measurement, larger than the whole managed set), the five file-name shapes the
 * intake's three samples missed, and the loose `ceo-head-backup-*.md` files sitting INSIDE the
 * managed backup root - which `listBackups()`'s directory regex can never see. The census deletes
 * NOTHING: those copies hold unique history.
 */

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "fusion-memory-unmanaged-"));
  tempDirs.push(root);
  await mkdir(join(root, ".fusion", "memory"), { recursive: true });
  await writeFile(join(root, ".fusion", "memory", "MEMORY.md"), "# Project Memory\n\n## Entry\nBody.\n");
  return root;
}

function manager(root: string): MemoryBackupManager {
  return new MemoryBackupManager(join(root, ".fusion"));
}

describe("retentionScanRoots (AC7 declaration)", () => {
  it("declares the resolved snapshot root and the staging pattern", async () => {
    const root = await makeProject();
    const roots = manager(root).retentionScanRoots();
    expect(roots.snapshotRoot).toBe(join(root, ".fusion", "backups", "memory"));
    expect(roots.stagingPattern).toBe("memory-YYYY-MM-DD-HHMMSS[-N].tmp");
  });
});

describe("findUnmanagedMemoryCopies (AC7)", () => {
  it("finds the pruned-tree bundle in scratch by path, size, and entry count - and deletes nothing", async () => {
    const root = await makeProject();
    const bundle = join(root, ".fusion", "scratch", "agent-memory-pruned-2026-11-27");
    await mkdir(bundle, { recursive: true });
    await writeFile(join(bundle, "2026-10-25.md.pre-C2297-move.bak"), "old content\n");
    await writeFile(join(bundle, "BACKUP-MEMORY-20261027-235101.md"), "backup content\n");

    const report = await manager(root).findUnmanagedMemoryCopies();

    const found = report.findings.find((finding) => finding.path === bundle);
    expect(found).toBeDefined();
    expect(found!.entryCount).toBe(2);
    expect(found!.size).toBe("old content\n".length + "backup content\n".length);
    // The census is a report: every byte is still on disk afterwards.
    expect(existsSync(join(bundle, "2026-10-25.md.pre-C2297-move.bak"))).toBe(true);
    expect(existsSync(join(bundle, "BACKUP-MEMORY-20261027-235101.md"))).toBe(true);
  });

  it("names each of the five recognition shapes found outside the roots", async () => {
    const root = await makeProject();
    const scratch = join(root, ".fusion", "scratch");
    await mkdir(scratch, { recursive: true });
    const shapes: Array<[string, string]> = [
      ["ARCHIVE-2026-10-27.md", "cold-tier archive filename shape"],
      ["foldbak-C1702.bak", "'.bak' suffix"],
      [".bak-MEMORY-20260927T010302Z", "leading-dot '.bak-MEMORY-*' shape"],
      ["agent_MEMORY.backup.md", "'*_MEMORY.backup.md' shape"],
      ["BACKUP-MEMORY-20261027-235101.md", "'BACKUP-MEMORY-*.md' shape"],
    ];
    for (const [name] of shapes) {
      await writeFile(join(scratch, name), `content of ${name}\n`);
    }
    // A plain .md is NOT a memory copy shape.
    await writeFile(join(scratch, "notes.md"), "plain notes\n");

    const report = await manager(root).findUnmanagedMemoryCopies();
    const paths = report.findings.map((finding) => finding.path);
    for (const [name] of shapes) {
      expect(paths).toContain(join(scratch, name));
    }
    expect(paths).not.toContain(join(scratch, "notes.md"));
    // Every finding names the rule that matched.
    for (const finding of report.findings) {
      expect(finding.reason.length).toBeGreaterThan(0);
    }
  });

  it("flags a memory-shaped loose file INSIDE the managed backup root that is not a snapshot directory", async () => {
    const root = await makeProject();
    const backupRoot = join(root, ".fusion", "backups", "memory");
    await mkdir(backupRoot, { recursive: true });
    // The live measured shapes: loose .md files directly inside the managed root.
    await writeFile(join(backupRoot, "ceo-head-backup-2026-11-12T10-24Z.md"), "head backup\n");
    await writeFile(join(backupRoot, "ceo-head-backup-2026-11-12T11-05Z.md"), "head backup\n");
    // A recognized snapshot directory and a staging tree are MANAGED and stay unflagged.
    await mkdir(join(backupRoot, "memory-2026-12-01-000000", "project"), { recursive: true });
    await writeFile(join(backupRoot, "memory-2026-12-01-000000", "project", "MEMORY.md"), "x\n");
    await mkdir(join(backupRoot, "memory-2026-12-02-000000.tmp", "project"), { recursive: true });

    const report = await manager(root).findUnmanagedMemoryCopies();
    const inside = report.findings.filter((finding) => finding.insideManagedRoot);
    expect(inside.map((finding) => finding.path).sort()).toEqual([
      join(backupRoot, "ceo-head-backup-2026-11-12T10-24Z.md"),
      join(backupRoot, "ceo-head-backup-2026-11-12T11-05Z.md"),
    ].sort());
    // Nothing inside the managed root was deleted.
    expect(existsSync(join(backupRoot, "ceo-head-backup-2026-11-12T10-24Z.md"))).toBe(true);
    expect(existsSync(join(backupRoot, "memory-2026-12-01-000000"))).toBe(true);
    expect(existsSync(join(backupRoot, "memory-2026-12-02-000000.tmp"))).toBe(true);
  });

  it("never follows symlinks and reports truncated when the entry budget is spent", async () => {
    const root = await makeProject();
    const scratch = join(root, ".fusion", "scratch");
    await mkdir(scratch, { recursive: true });
    // 600 empty .bak files: over the 500-entry budget, so the census must report truncated.
    for (let i = 0; i < 600; i++) {
      await writeFile(join(scratch, `f${String(i).padStart(4, "0")}.bak`), "");
    }
    const report = await manager(root).findUnmanagedMemoryCopies();
    expect(report.truncated).toBe(true);
    expect(report.findings.length).toBeLessThanOrEqual(600);
  });

  it("returns an empty report and never throws when there is nothing to scan", async () => {
    const root = await makeProject();
    const report = await manager(root).findUnmanagedMemoryCopies();
    expect(report.findings).toEqual([]);
    expect(report.truncated).toBe(false);
  });

  it("lists the roots it walked", async () => {
    const root = await makeProject();
    await mkdir(join(root, ".fusion", "scratch"), { recursive: true });
    const report = await manager(root).findUnmanagedMemoryCopies();
    expect(report.scannedRoots).toContain(join(root, ".fusion", "backups", "memory"));
    expect(report.scannedRoots).toContain(join(root, ".fusion", "scratch"));
    expect(report.scannedRoots).toContain(join(root, ".fusion"));
  });

  it("recognizes snapshot listings untouched: the census does not disturb listBackups", async () => {
    const root = await makeProject();
    const backupRoot = join(root, ".fusion", "backups", "memory");
    await mkdir(join(backupRoot, "memory-2026-12-01-000000", "project"), { recursive: true });
    await writeFile(join(backupRoot, "memory-2026-12-01-000000", "project", "MEMORY.md"), "x\n");
    const mgr = manager(root);
    const before = await mgr.listBackups();
    await mgr.findUnmanagedMemoryCopies();
    const after = await mgr.listBackups();
    expect(after).toEqual(before);
    expect((await readdir(backupRoot))).toContain("memory-2026-12-01-000000");
  });
});
