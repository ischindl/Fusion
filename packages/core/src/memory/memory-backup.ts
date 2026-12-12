import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { ProjectSettings } from "../types.js";
import { MEMORY_WORKSPACE_PATH } from "./memory-backend.js";
import { MEMORY_ARCHIVE_FILENAME_PREFIX } from "./memory-archive-filename.js";
import type { TempFsStatfsLike } from "../temp-fs-diagnostics.js";
import { validateBackupSchedule } from "../backup/backup.js";
import {
  MEMORY_BACKUP_RETENTION_MAX_BYTES,
  memoryBackupCapacityRefusalError,
  preflightMemoryBackupCapacity,
} from "./memory-backup-capacity.js";

export const MEMORY_BACKUP_SCHEDULE_NAME = "Memory Backup";
const AGENT_MEMORY_ROOT = ".fusion/agent-memory";

/*
FNXC:MemorySnapshotRetention 2026-12-01-13:48 (RUFU-1301):
`createBackup` stages its copy at `<name>.tmp` and removes that staging tree only inside its OWN catch.
A copy interrupted by anything other than its own error — a process death under a deploy, a restart, an
OOM kill — therefore leaves a complete partial tree behind, and no reclaim path could ever see it:
`listBackups` filters entries through a regex with no `.tmp` arm, and `cleanupOldBackups` deletes only
what that listing returns. Measured on one project: 9 abandoned staging trees, 0.50 GB, the oldest three
days old, while the same disk reported only 119 GB free. An abandoned partial is immortal bytes of the
exact kind a snapshot exists to protect.
The age bound is what makes reclaiming them safe rather than destructive: a full copy of a 40 MB tree
measures <1 s on this host, so a staging tree older than this bound is not an in-flight write in this or
another process, it is debris. Nothing younger is ever touched.
*/
export const MEMORY_BACKUP_PARTIAL_MAX_AGE_MS = 6 * 60 * 60_000;
const ABANDONED_PARTIAL_ENTRY = /^memory-\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?\.tmp$/;

/*
FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
The human-readable shape of the staging entry, declared beside the regex it mirrors so
`retentionScanRoots()` can name the pattern retention inspects without restating it at a call site.
*/
export const MEMORY_BACKUP_STAGING_PATTERN_SHAPE = "memory-YYYY-MM-DD-HHMMSS[-N].tmp";
const SNAPSHOT_ENTRY = /^memory-\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?$/;

type MemoryBackupScope = "project" | "agents" | "all";

/*
FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
Targeted coverage is a CAPABILITY, not a scope. `MemoryBackupScope` is a schema enum
(`MEMORY_BACKUP_SCOPE_VALUES` in the settings schema plus the dashboard zod mirror), so a fourth
value there is a settings migration; the targeted snapshot path is a separate manager method instead.
Do not "fix" the missing enum arm by adding one.
*/

/** One file a targeted snapshot secures: an absolute source and its snapshot-relative destination. */
export interface TargetedBackupFile {
  /** Absolute path of the source file (e.g. `<root>/.fusion/memory/MEMORY.md`). */
  sourcePath: string;
  /**
   * Snapshot-relative path, in the SAME layout the whole-tree copy uses so `restoreBackup()` stays
   * compatible: `project/MEMORY.md` for the project file, `agents/<agentId>/MEMORY.md` for an
   * agent file.
   */
  snapshotRelPath: string;
}

/** The declared inventory of what retention inspects (AC7). */
export interface RetentionScanRoots {
  /** Resolved absolute path of the managed snapshot root (from `getBackupDirPath()`, never the relative field). */
  snapshotRoot: string;
  /** The staging name shape reclaimable beneath it (see `MEMORY_BACKUP_STAGING_PATTERN_SHAPE`). */
  stagingPattern: string;
}

/** One memory-shaped copy that exists OUTSIDE the declared retention inventory. Reported, never deleted. */
export interface UnmanagedMemoryCopyFinding {
  /** Absolute path of the copy (file, or directory when the copy is a bundle). */
  path: string;
  /** Bytes: the file's own size, or a capped recursive sum for a directory bundle. */
  size: number;
  /** Files counted (1 for a file; capped recursive count for a bundle). */
  entryCount: number;
  /** True when the copy sits inside the managed backup root but is not a recognized snapshot entry. */
  insideManagedRoot: boolean;
  /** Which recognition rule matched, in operator-readable words. */
  reason: string;
}

/** The census report: findings plus the roots actually walked and whether the entry cap truncated it. */
export interface UnmanagedMemoryCopiesReport {
  findings: UnmanagedMemoryCopyFinding[];
  scannedRoots: string[];
  truncated: boolean;
}

/** One snapshot that proved it holds requested files byte-identically. */
export interface SnapshotCoverageResult {
  filename: string;
  path: string;
}

export interface MemoryBackupInfo {
  filename: string;
  createdAt: string;
  size: number;
  path: string;
  scope: MemoryBackupScope;
  entryCount: number;
}

export interface MemoryBackupOptions {
  backupDir?: string;
  retention?: number;
  scope?: MemoryBackupScope;
  /**
   * Injectable statfs probe for the free-space preflight (AC4). Defaults to `node:fs.statfsSync`
   * inside `memory-backup-capacity.ts`; a fake makes the refusal paths testable without a real
   * nearly-full volume.
   */
  statfs?: (path: string) => TempFsStatfsLike;
}

export class MemoryBackupManager {
  private fusionDir: string;
  private backupDir: string;
  private retention: number;
  private scope: MemoryBackupScope;
  private statfs?: (path: string) => TempFsStatfsLike;

  constructor(fusionDir: string, options?: MemoryBackupOptions) {
    this.fusionDir = fusionDir;
    this.backupDir = options?.backupDir ?? ".fusion/backups/memory";
    this.retention = options?.retention ?? 14;
    this.scope = options?.scope ?? "all";
    this.statfs = options?.statfs;
  }

  private getProjectRoot(): string {
    return resolve(this.fusionDir, "..");
  }

  private getBackupDirPath(): string {
    return resolve(this.getProjectRoot(), this.backupDir);
  }

  private async collectSources() {
    const root = this.getProjectRoot();
    const projectPath = join(root, MEMORY_WORKSPACE_PATH);
    const agentsPath = join(root, AGENT_MEMORY_ROOT);
    const includeProject = this.scope !== "agents";
    const includeAgents = this.scope !== "project";
    const sources: Array<{ source: string; target: string }> = [];

    if (includeProject && existsSync(projectPath)) {
      sources.push({ source: projectPath, target: "project" });
    }
    if (includeAgents && existsSync(agentsPath)) {
      sources.push({ source: agentsPath, target: "agents" });
    }

    if (sources.length === 0) {
      throw new Error(`No memory sources found for scope '${this.scope}' (.fusion/memory or .fusion/agent-memory)`);
    }

    return sources;
  }

  /*
  FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
  The free-space and byte-projection preflight (AC4) runs BEFORE any copying in both create paths.
  A refusal here writes NOTHING: no directory, no `.tmp` staging tree. The thrown error is the typed
  `MemoryBackupCapacityRefusalError` whose message carries the shared refusal token, so the CLI
  output, the automation arms, and the engine's `disk-space` stage mapping all consume one literal.
  The incoming estimate is measured from the sources (or the targeted file list) before the copy,
  because a preflight that guesses is the guess an operator will act on.
  */
  private async preflightOrFail(backupDirPath: string, incomingBytes: number): Promise<void> {
    const backups = await this.listBackups();
    const verdict = preflightMemoryBackupCapacity({
      backupDirPath,
      retainedBytes: backups.reduce((total, backup) => total + backup.size, 0),
      retainedSizesOldestFirst: [...backups].reverse().map((backup) => backup.size),
      existingEntryCount: backups.length,
      incomingBytes,
      ...(this.statfs ? { statfs: this.statfs } : {}),
    });
    if (!verdict.ok) {
      throw memoryBackupCapacityRefusalError(verdict);
    }
  }

  async createBackup(): Promise<MemoryBackupInfo> {
    const backupDirPath = this.getBackupDirPath();
    await mkdir(backupDirPath, { recursive: true });

    const sources = await this.collectSources();

    // Measure the incoming bytes from the sources themselves, before the copy starts.
    let incomingBytes = 0;
    for (const { source } of sources) {
      incomingBytes += (await getDirectoryStats(source)).size;
    }
    await this.preflightOrFail(backupDirPath, incomingBytes);

    const baseName = `memory-${formatTimestamp(new Date())}`;

    let filename = baseName;
    let finalPath = join(backupDirPath, filename);
    let tmpPath = `${finalPath}.tmp`;
    let counter = 1;

    while (existsSync(finalPath) || existsSync(tmpPath)) {
      filename = `${baseName}-${counter}`;
      finalPath = join(backupDirPath, filename);
      tmpPath = `${finalPath}.tmp`;
      counter++;
    }

    try {
      await mkdir(tmpPath, { recursive: true });
      for (const { source, target } of sources) {
        const targetPath = join(tmpPath, target);
        await cp(source, targetPath, { recursive: true, preserveTimestamps: true });
      }
      await rename(tmpPath, finalPath);
    } catch (error) {
      await rm(tmpPath, { recursive: true, force: true });
      throw error;
    }

    return this.buildInfo(filename, finalPath);
  }

  /*
  FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
  Targeted snapshot (AC2): secures EXACTLY the files the caller lists, in the same snapshot layout
  (`project/...`, `agents/...`) and with the SAME staging lifecycle RUFU-1301 built - a `.tmp` tree,
  then `rename`, reclaimable by `removeAbandonedPartials()` under the same name shape. No third
  staging shape is introduced. The whole-tree `createBackup()` above stays reachable as the fallback
  for callers that ask for a full copy (the CLI, cron, and any scope-narrowed operator request); the
  maintenance pass uses this method for the files it actually rewrites, which is what stops a pass
  from photocopying a 1.6 GB tree to protect one 30 KB file.
  */
  async createTargetedBackup(files: TargetedBackupFile[]): Promise<MemoryBackupInfo> {
    if (files.length === 0) {
      throw new Error("Targeted memory backup requires at least one file");
    }
    const backupDirPath = this.getBackupDirPath();
    await mkdir(backupDirPath, { recursive: true });

    // Measure before copying: every source must be a real file, and the sum is the preflight input.
    let incomingBytes = 0;
    for (const file of files) {
      const st = await stat(file.sourcePath);
      if (!st.isFile()) {
        throw new Error(`Targeted memory backup source is not a file: ${file.sourcePath}`);
      }
      incomingBytes += st.size;
    }
    await this.preflightOrFail(backupDirPath, incomingBytes);

    const baseName = `memory-${formatTimestamp(new Date())}`;
    let filename = baseName;
    let finalPath = join(backupDirPath, filename);
    let tmpPath = `${finalPath}.tmp`;
    let counter = 1;
    while (existsSync(finalPath) || existsSync(tmpPath)) {
      filename = `${baseName}-${counter}`;
      finalPath = join(backupDirPath, filename);
      tmpPath = `${finalPath}.tmp`;
      counter++;
    }

    try {
      await mkdir(tmpPath, { recursive: true });
      for (const file of files) {
        const targetPath = join(tmpPath, file.snapshotRelPath);
        await mkdir(dirname(targetPath), { recursive: true });
        await cp(file.sourcePath, targetPath);
      }
      await rename(tmpPath, finalPath);
    } catch (error) {
      await rm(tmpPath, { recursive: true, force: true });
      throw error;
    }

    return this.buildInfo(filename, finalPath);
  }

  /*
  FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
  Per-file coverage proof (AC2). "The snapshot has a directory for this scope" is the lie this
  replaces: `buildInfo()` derives `scope` from which subdirectories EXIST, so a snapshot holding one
  agent file reads as covering every agent target. A snapshot covers a file only when it contains
  that exact relative path with byte-identical content. Newest snapshot wins on duplicates. An empty
  probe list is NEVER vacuously covered - absence of a request is not proof of coverage.
  */
  async findCoveringSnapshot(
    probe: Array<{ relPath: string; content: Buffer }>,
  ): Promise<SnapshotCoverageResult | null> {
    if (probe.length === 0) return null;
    const backups = await this.listBackups(); // newest-first
    for (const backup of backups) {
      let covered = true;
      for (const item of probe) {
        try {
          const bytes = await readFile(join(backup.path, item.relPath));
          if (!bytes.equals(item.content)) {
            covered = false;
            break;
          }
        } catch {
          covered = false;
          break;
        }
      }
      if (covered) return { filename: backup.filename, path: backup.path };
    }
    return null;
  }

  /*
  FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
  `fn memory-backup --create` no longer pretends a snapshot exists when nothing changed: if the
  newest snapshot already holds every source file byte-identically, the pass writes NOTHING and
  reports `skipped-already-covered`. The whole source tree is read into memory for the comparison
  (measured ~80 MB at the 2026-11-29 tree size); that is acceptable for the CLI/cron callers of this
  method and is exactly why the maintenance pass uses per-file coverage on its pending targets
  instead of walking the whole tree here.
  */
  async createBackupIfChanged(): Promise<{
    created: boolean;
    backup?: MemoryBackupInfo;
    skippedReason?: "skipped-already-covered";
    coveredFiles?: number;
    coveringSnapshot?: string;
  }> {
    const sources = await this.collectSources();
    const probe: Array<{ relPath: string; content: Buffer }> = [];
    for (const { source, target } of sources) {
      const files = await listFilesRecursive(source);
      for (const file of files) {
        probe.push({ relPath: join(target, relative(source, file)), content: await readFile(file) });
      }
    }
    if (probe.length === 0) {
      // No memory files at all: fall through to createBackup, which throws the named scope error.
      const backup = await this.createBackup();
      return { created: true, backup };
    }
    const covering = await this.findCoveringSnapshot(probe);
    if (covering) {
      return {
        created: false,
        skippedReason: "skipped-already-covered",
        coveredFiles: probe.length,
        coveringSnapshot: covering.filename,
      };
    }
    const backup = await this.createBackup();
    return { created: true, backup };
  }

  async listBackups(): Promise<MemoryBackupInfo[]> {
    const backupDirPath = this.getBackupDirPath();
    try {
      const entries = await readdir(backupDirPath);
      const backups: MemoryBackupInfo[] = [];
      for (const entry of entries) {
        if (!SNAPSHOT_ENTRY.test(entry)) continue;
        const fullPath = join(backupDirPath, entry);
        const st = await stat(fullPath);
        if (!st.isDirectory()) continue;
        backups.push(await this.buildInfo(entry, fullPath));
      }
      return backups.sort((a, b) => {
        const timeCompare = b.createdAt.localeCompare(a.createdAt);
        if (timeCompare !== 0) return timeCompare;
        return b.filename.localeCompare(a.filename);
      });
    } catch {
      return [];
    }
  }

  /*
  FNXC:MemorySnapshotRetention 2026-12-01-13:48 (RUFU-1301):
  Reclaims abandoned staging trees alongside the retention window, because this is the one routine the
  snapshot producers (the `fn memory backup` command and the long-term memory maintenance sweep) call,
  and a retention pass that leaves 0.5 GB of debris behind is not a cleanup. Returns the combined count
  so both callers keep their existing single-number report.

  Two bounds, both deliberate:
  - `keep` floors at 1. A caller that constructs the manager with `retention: 0` (the settings schema
    default is 14, but the engine's `withEvictableRetention` guard sits in a different package) would
    otherwise compute `slice(0, length - 0)` = every backup, and a retention knob reading of `0` must
    never be readable as "delete the only copy you have".
  - `nowMs` is a parameter so the age test is reachable from a test without waiting six hours.

  FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
  The COUNT is now a floor beside a byte ceiling (AC6), not the whole bound. Measured shape: the same
  `retention: 14` bounded a 22.4 GB set when copies measured 1.6 GB and ~1.2 GB when they measured
  ~86 MB, and no branch ever asked how many bytes - a count-only bound is green in both cases.
  Eviction order is unchanged in spirit: oldest-first, and the newest snapshot is never collectable
  (`keep >= 1` survives the byte arm too, so a single copy larger than the ceiling is reported by the
  preflight refusal rather than silently deleted). Every RUFU-1301 behavior is preserved: the count
  floor, the age-gated abandoned-staging reclaim, and the resolved-path read.
  */
  async cleanupOldBackups(nowMs: number = Date.now()): Promise<number> {
    const abandoned = await this.removeAbandonedPartials(nowMs);
    const backups = await this.listBackups();
    if (backups.length === 0) return abandoned;
    const keep = Math.max(1, this.retention);
    // Count bound: everything beyond the newest `keep` entries is over-retention (RUFU-441 shape).
    const overCount = backups.length > keep ? backups.slice(keep) : [];
    // Byte bound over the count-retained set (which is newest-first): evict oldest-first while the
    // set exceeds the ceiling, never below the single newest copy.
    const retained = backups.slice(0, Math.min(backups.length, keep));
    let sum = retained.reduce((total, backup) => total + backup.size, 0);
    const overBytes: MemoryBackupInfo[] = [];
    for (let i = retained.length - 1; i >= 1; i--) {
      if (sum <= MEMORY_BACKUP_RETENTION_MAX_BYTES) break;
      overBytes.push(retained[i]);
      sum -= retained[i].size;
    }
    const toDelete = [...overCount, ...overBytes];
    let deleted = 0;
    for (const backup of toDelete) {
      try {
        await rm(backup.path, { recursive: true, force: true });
        deleted++;
      } catch {
        // ignore
      }
    }
    return abandoned + deleted;
  }

  /*
  FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
  AC7: retention DECLARES the paths it inspects. The census of unmanaged copies is defined against
  this inventory, and the snapshot root comes from `getBackupDirPath()` - never the configured
  RELATIVE field, which would resolve against the process cwd (the same bug RUFU-1301's first
  version shipped with).
  */
  retentionScanRoots(): RetentionScanRoots {
    return {
      snapshotRoot: this.getBackupDirPath(),
      stagingPattern: MEMORY_BACKUP_STAGING_PATTERN_SHAPE,
    };
  }

  /*
  FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
  AC7 census: report memory-shaped copies that exist OUTSIDE the declared retention inventory, by
  path, size, and entry count - and delete NOTHING. Those copies hold unique history (the measured
  terc: `.fusion/scratch/agent-memory-pruned-2026-11-27`, 1.6 GB / 850 files, larger than the whole
  managed set), and the deliverable is a named finding an operator can read, not a cleanup.

  The walk is BOUNDED on three axes: entry budget (`UNMANAGED_SCAN_MAX_ENTRIES`), depth (3 under
  `scratch/`), and no symlink following (a link out of `.fusion/` is never walked). The user's home
  directory is never a scan root. The scan covers the measured live shapes: the managed backup root
  (where `listBackups()`'s directory regex can never see a loose `ceo-head-backup-*.md`), the
  scratch tree, the `.fusion` top level, and depth-2 inside the two live memory trees.
  */
  async findUnmanagedMemoryCopies(): Promise<UnmanagedMemoryCopiesReport> {
    const root = this.getProjectRoot();
    const managedRoot = this.getBackupDirPath();
    const findings: UnmanagedMemoryCopyFinding[] = [];
    const scannedRoots: string[] = [managedRoot];
    let budget = UNMANAGED_SCAN_MAX_ENTRIES;
    let truncated = false;
    const deps: UnmanagedWalkDeps = {
      takeBudget: () => budget-- > 0,
      onBudgetExhausted: () => { truncated = true; },
    };

    const recordFile = async (filePath: string, reason: string, insideManagedRoot: boolean): Promise<void> => {
      if (budget-- <= 0) { truncated = true; return; }
      try {
        const st = await stat(filePath);
        if (!st.isFile()) return;
        findings.push({ path: filePath, size: st.size, entryCount: 1, insideManagedRoot, reason });
      } catch {
        // best-effort per entry, same discipline as the retention loop
      }
    };
    const recordBundle = async (dirPath: string, reason: string): Promise<void> => {
      if (budget-- <= 0) { truncated = true; return; }
      const stats = await cappedDirectoryStats(dirPath, budget);
      findings.push({ path: dirPath, size: stats.size, entryCount: stats.entryCount, insideManagedRoot: false, reason });
    };

    // 1. The managed backup root: anything that is neither a recognized snapshot directory nor a
    //    staging entry, and looks memory- or backup-shaped, is unmanaged bytes inside the house.
    try {
      const entries = await readdir(managedRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (budget-- <= 0) { truncated = true; break; }
        if (entry.isDirectory() && SNAPSHOT_ENTRY.test(entry.name)) continue;
        if (ABANDONED_PARTIAL_ENTRY.test(entry.name)) continue;
        const match = matchMemoryCopyPattern(entry.name);
        const memoryShaped = match !== undefined || /memory|backup/i.test(entry.name);
        if (!memoryShaped) continue;
        const fullPath = join(managedRoot, entry.name);
        if (entry.isDirectory()) {
          await recordBundle(fullPath, match?.reason ?? "non-snapshot directory inside the managed backup root");
        } else {
          await recordFile(fullPath, match?.reason ?? "non-snapshot file inside the managed backup root", true);
        }
      }
    } catch {
      // An unreadable backup root is reported by the listing lanes, not by this census.
    }

    // 2. The scratch tree and the `.fusion` top level: bounded walks for the pruned-bundle shape
    //    (`.bak`, `BACKUP-MEMORY-*.md`, memory-named directories) that retention never sees.
    //    The live memory trees are deliberately NOT scan roots: an `ARCHIVE-*.md` and a dated daily
    //    file inside them are legitimate managed content, and flagging them would turn the census
    //    into noise. A copy only becomes a finding outside the places the memory system declares.
    const scratchRoot = join(root, ".fusion", "scratch");
    if (existsSync(scratchRoot)) {
      scannedRoots.push(scratchRoot);
      await walkForUnmanagedCopies(scratchRoot, 0, UNMANAGED_SCAN_MAX_DEPTH, deps, recordFile, recordBundle);
    }
    const fusionRoot = join(root, ".fusion");
    scannedRoots.push(fusionRoot);
    await walkForUnmanagedCopies(fusionRoot, 0, 1, deps, recordFile, recordBundle, {
      skipNames: new Set(["memory", "agent-memory", "scratch", "tasks", "worktrees", "recovery", "backups"]),
    });

    return { findings, scannedRoots, truncated };
  }

  /**
   * Removes staging trees left by a copy that never completed. Age-gated on `mtime` (see
   * `MEMORY_BACKUP_PARTIAL_MAX_AGE_MS`), matched to the exact staging name shape so nothing a human
   * placed in the backup directory can be collected here, and best-effort per entry on the same
   * discipline as the retention loop above: one undeletable tree must not abort the rest of the sweep.
   */
  private async removeAbandonedPartials(nowMs: number): Promise<number> {
    let entries: string[];
    // `getBackupDirPath()`, never `this.backupDir`: the field is the configured RELATIVE shape and would
    // resolve against the process cwd. The `catch` below is best-effort by design, so a wrong path here
    // would look exactly like "no debris found" — which is how this first shipped.
    const backupRoot = this.getBackupDirPath();
    try {
      entries = await readdir(backupRoot);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!ABANDONED_PARTIAL_ENTRY.test(entry)) continue;
      const fullPath = join(backupRoot, entry);
      try {
        const st = await stat(fullPath);
        if (nowMs - st.mtimeMs < MEMORY_BACKUP_PARTIAL_MAX_AGE_MS) continue;
        await rm(fullPath, { recursive: true, force: true });
        removed++;
      } catch {
        // ignore
      }
    }
    return removed;
  }

  async restoreBackup(filename: string, opts?: { overwrite?: boolean }): Promise<void> {
    const backupRoot = join(this.getBackupDirPath(), filename);
    const sourceProject = join(backupRoot, "project");
    const sourceAgents = join(backupRoot, "agents");

    const hasProject = existsSync(sourceProject);
    const hasAgents = existsSync(sourceAgents);
    if (!hasProject && !hasAgents) {
      throw new Error(`Memory backup not found or empty: ${filename}`);
    }

    if (hasProject) {
      await this.restoreTree(sourceProject, join(this.getProjectRoot(), MEMORY_WORKSPACE_PATH), opts?.overwrite === true);
    }
    if (hasAgents) {
      await this.restoreTree(sourceAgents, join(this.getProjectRoot(), AGENT_MEMORY_ROOT), opts?.overwrite === true);
    }
  }

  private async restoreTree(sourceDir: string, destinationDir: string, overwrite: boolean): Promise<void> {
    const files = await listFilesRecursive(sourceDir);
    for (const file of files) {
      const rel = relative(sourceDir, file);
      const destFile = join(destinationDir, rel);
      await mkdir(dirname(destFile), { recursive: true });

      if (existsSync(destFile) && !overwrite) {
        const [srcBuf, dstBuf] = await Promise.all([readFile(file), readFile(destFile)]);
        if (!srcBuf.equals(dstBuf)) {
          throw new Error(`Restore would overwrite modified memory file: ${destFile}`);
        }
        continue;
      }

      const tmp = `${destFile}.tmp-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const content = await readFile(file);
      await writeFile(tmp, content);
      await rename(tmp, destFile);
    }
  }

  private async buildInfo(filename: string, fullPath: string): Promise<MemoryBackupInfo> {
    const stats = await stat(fullPath);
    const sizeAndCount = await getDirectoryStats(fullPath);
    const match = filename.match(/^memory-(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})(?:-\d+)?$/);
    const createdAt = match
      ? `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`
      : stats.mtime.toISOString();
    const hasProject = existsSync(join(fullPath, "project"));
    const hasAgents = existsSync(join(fullPath, "agents"));
    const scope: MemoryBackupScope = hasProject && hasAgents ? "all" : hasProject ? "project" : "agents";

    return {
      filename,
      createdAt,
      size: sizeAndCount.size,
      path: fullPath,
      scope,
      entryCount: sizeAndCount.entryCount,
    };
  }
}

export function createMemoryBackupManager(
  fusionDir: string,
  settings?: Partial<ProjectSettings>,
  extra?: Pick<MemoryBackupOptions, "statfs">,
): MemoryBackupManager {
  return new MemoryBackupManager(fusionDir, {
    backupDir: sanitizeMemoryBackupDir(fusionDir, canonicalizeMemoryBackupDir(settings?.memoryBackupDir)),
    retention: settings?.memoryBackupRetention,
    scope: settings?.memoryBackupScope,
    ...(extra?.statfs ? { statfs: extra.statfs } : {}),
  });
}

export async function runMemoryBackupCommand(
  fusionDir: string,
  settings: ProjectSettings,
  extra?: Pick<MemoryBackupOptions, "statfs">,
): Promise<{ success: boolean; output: string; backupPath?: string; deletedCount?: number }> {
  if (settings.memoryBackupSchedule && !validateMemoryBackupSchedule(settings.memoryBackupSchedule)) {
    return { success: false, output: `Invalid memory backup schedule: ${settings.memoryBackupSchedule}` };
  }

  const manager = createMemoryBackupManager(fusionDir, settings, extra);
  try {
    /*
    FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
    `--create` reports `skipped-already-covered` instead of pretending a snapshot exists when the
    newest snapshot already holds every source file byte-identically (AC1 at the CLI/cron surface).
    A capacity refusal arrives as the typed error whose message carries the shared refusal token, so
    the CLI, the cron/routine in-process arms, and the automation-step executor all propagate one
    identifiable sentence rather than a generic failure.
    */
    const outcome = await manager.createBackupIfChanged();
    // Measure the pre-eviction set BEFORE the sweep runs; measuring after it would report zero freed.
    const before = outcome.created ? await manager.listBackups() : [];
    const deletedCount = await manager.cleanupOldBackups();
    if (!outcome.created) {
      const output = `Memory backup skipped-already-covered: newest snapshot ${outcome.coveringSnapshot} already contains ${outcome.coveredFiles} file(s) byte-identically. Removed ${deletedCount} old backup(s).`;
      return { success: true, output, deletedCount };
    }
    const backup = outcome.backup!;
    /*
    FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
    Eviction is a data-loss risk, so the create output reports the retained-set bytes, the bytes
    freed, and the count retained (AC6). Measured before-and-after around the sweep: two bounded
    directory walks on a CLI/cron path, never on the maintenance tick.
    */
    const beforeBytes = before.reduce((total, item) => total + item.size, 0);
    const retained = await manager.listBackups();
    const retainedBytes = retained.reduce((total, item) => total + item.size, 0);
    const freedBytes = Math.max(0, beforeBytes - retainedBytes);
    const retainedSummary = `Retained set: ${retained.length} snapshot(s), ${formatBytes(retainedBytes)}.`;
    const output = deletedCount > 0
      ? `Memory backup created: ${backup.filename} (${formatBytes(backup.size)}). Removed ${deletedCount} old backup(s) (${formatBytes(freedBytes)} freed). ${retainedSummary}`
      : `Memory backup created: ${backup.filename} (${formatBytes(backup.size)}). ${retainedSummary}`;
    return { success: true, output, backupPath: backup.path, deletedCount };
  } catch (error) {
    return { success: false, output: `Memory backup failed: ${(error as Error).message}` };
  }
}

export const validateMemoryBackupSchedule = validateBackupSchedule;

export async function syncMemoryBackupAutomation(
  automationStore: import("../automation/automation-store.js").AutomationStore,
  settings: ProjectSettings,
): Promise<import("../automation/automation.js").ScheduledTask | undefined> {
  const { AutomationStore } = await import("../automation/automation-store.js");
  const schedules = await automationStore.listSchedules();
  const existing = schedules.find((s) => s.name === MEMORY_BACKUP_SCHEDULE_NAME);

  if (!settings.memoryBackupEnabled) {
    if (existing) await automationStore.deleteSchedule(existing.id);
    return undefined;
  }

  const schedule = settings.memoryBackupSchedule || "0 3 * * *";
  if (!AutomationStore.isValidCron(schedule)) {
    throw new Error(`Invalid backup schedule: ${schedule}`);
  }

  const command = "fn memory-backup --create";
  if (existing) {
    return await automationStore.updateSchedule(existing.id, {
      scheduleType: "custom",
      cronExpression: schedule,
      command,
      enabled: true,
    });
  }

  return await automationStore.createSchedule({
    name: MEMORY_BACKUP_SCHEDULE_NAME,
    description: "Automatic memory backup based on project settings",
    scheduleType: "custom",
    cronExpression: schedule,
    command,
    enabled: true,
  });
}

export async function syncMemoryBackupRoutine(
  routineStore: import("../automation/routine-store.js").RoutineStore,
  settings: ProjectSettings,
): Promise<import("../automation/routine.js").Routine | undefined> {
  const { RoutineStore } = await import("../automation/routine-store.js");
  const routines = await routineStore.listRoutines();
  const existing = routines.find((routine) => routine.name === MEMORY_BACKUP_SCHEDULE_NAME);

  if (!settings.memoryBackupEnabled) {
    if (existing) {
      await routineStore.deleteRoutine(existing.id);
    }
    return undefined;
  }

  const schedule = settings.memoryBackupSchedule || "0 3 * * *";
  if (!RoutineStore.isValidCron(schedule)) {
    throw new Error(`Invalid backup schedule: ${schedule}`);
  }

  const command = "fn memory-backup --create";
  if (existing) {
    return await routineStore.updateRoutine(existing.id, {
      trigger: { type: "cron" as const, cronExpression: schedule },
      command,
      enabled: true,
    });
  }

  return await routineStore.createRoutine({
    name: MEMORY_BACKUP_SCHEDULE_NAME,
    description: "Automatic memory backup based on project settings",
    agentId: "",
    trigger: { type: "cron" as const, cronExpression: schedule },
    command,
    enabled: true,
    scope: "project" as const,
  });
}

function canonicalizeMemoryBackupDir(dir: string | undefined): string | undefined {
  if (dir === ".kb/backups/memory") return ".fusion/backups/memory";
  return dir;
}

function sanitizeMemoryBackupDir(fusionDir: string, dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  if (dir.startsWith("/") || dir.startsWith("\\") || /^[a-zA-Z]:/.test(dir) || dir.includes("..")) {
    throw new Error(`Invalid memory backup directory: ${dir}`);
  }
  const projectRoot = resolve(fusionDir, "..");
  const resolved = resolve(projectRoot, dir);
  const rel = relative(projectRoot, resolved);
  if (rel.startsWith("..") || rel.includes(`..${sep}`)) {
    throw new Error(`Invalid memory backup directory: ${dir}`);
  }
  return rel || ".";
}

function formatTimestamp(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const seconds = String(date.getUTCSeconds()).padStart(2, "0");
  return `${year}-${month}-${day}-${hours}${minutes}${seconds}`;
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

async function getDirectoryStats(dir: string): Promise<{ size: number; entryCount: number }> {
  const entries = await readdir(dir, { withFileTypes: true });
  let size = 0;
  let entryCount = 0;
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await getDirectoryStats(fullPath);
      size += nested.size;
      entryCount += nested.entryCount;
      continue;
    }
    if (entry.isFile()) {
      const st = await stat(fullPath);
      size += st.size;
      entryCount++;
    }
  }
  return { size, entryCount };
}

async function listFilesRecursive(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listFilesRecursive(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

/*
FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
AC7 recognition rules - a CLOSED exported list of the memory-copy name shapes actually measured on
this disk, which the intake's three-sample list did not cover: `ARCHIVE-*.md` (the cold tier, built
from core's `MEMORY_ARCHIVE_FILENAME_PREFIX` rather than a restated literal), the `*.bak` suffix,
the LEADING-dot `.bak-MEMORY-*` form (present live in `.fusion/scratch`), `*_MEMORY.backup.md`, and
`BACKUP-MEMORY-*.md`. A list built only from the intake's samples would miss two of the five live
shapes. The rule is a list, not a negation: a new shape is added here deliberately, never inferred.
*/
const MEMORY_COPY_NAME_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: new RegExp(`^${MEMORY_ARCHIVE_FILENAME_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\d{4}-\\d{2}-\\d{2}\\.md$`),
    reason: "cold-tier archive filename shape (ARCHIVE-YYYY-MM-DD.md)",
  },
  { pattern: /\.bak$/, reason: "'.bak' suffix" },
  { pattern: /^\.bak-MEMORY-/, reason: "leading-dot '.bak-MEMORY-*' shape" },
  { pattern: /_MEMORY\.backup\.md$/, reason: "'*_MEMORY.backup.md' shape" },
  { pattern: /^BACKUP-MEMORY-.*\.md$/, reason: "'BACKUP-MEMORY-*.md' shape" },
];

function matchMemoryCopyPattern(name: string): { reason: string } | undefined {
  for (const candidate of MEMORY_COPY_NAME_PATTERNS) {
    if (candidate.pattern.test(name)) return { reason: candidate.reason };
  }
  return undefined;
}

/** The census walk bounds: an entry budget and a depth cap. Both are code-owned, not knobs. */
const UNMANAGED_SCAN_MAX_ENTRIES = 500;
const UNMANAGED_SCAN_MAX_DEPTH = 3;

interface UnmanagedWalkDeps {
  /** Decrement-and-test; false means the entry budget is spent. */
  takeBudget: () => boolean;
  onBudgetExhausted: () => void;
}

interface UnmanagedWalkOptions {
  /** Directory names never descended into (the `.fusion` top level skips the live trees and the managed root). */
  skipNames?: Set<string>;
}

/*
FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
The bounded walk behind `findUnmanagedMemoryCopies()`. Symlinks are never followed (a link out of
`.fusion/` is not walked), the entry budget and depth cap bound the walk (the scratch tree is where
agents already write gigabytes, and an unbounded census turns a retention helper into a disk
stall), and a memory-NAMED directory is recorded as one bundle and NOT descended into - the bundle
is the finding, and descending would double-report its contents.
*/
async function walkForUnmanagedCopies(
  dir: string,
  depth: number,
  maxDepth: number,
  deps: UnmanagedWalkDeps,
  recordFile: (filePath: string, reason: string, insideManagedRoot: boolean) => Promise<void>,
  recordBundle: (dirPath: string, reason: string) => Promise<void>,
  options?: UnmanagedWalkOptions,
): Promise<void> {
  let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean; isSymbolicLink: () => boolean }>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!deps.takeBudget()) {
      deps.onBudgetExhausted();
      return;
    }
    if (entry.isSymbolicLink()) continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (options?.skipNames?.has(entry.name)) continue;
      const match = matchMemoryCopyPattern(entry.name);
      if (match || /memory/i.test(entry.name)) {
        await recordBundle(fullPath, match?.reason ?? "memory-named directory outside the managed backup root");
        continue;
      }
      if (depth < maxDepth) {
        await walkForUnmanagedCopies(fullPath, depth + 1, maxDepth, deps, recordFile, recordBundle, options);
      }
      continue;
    }
    if (entry.isFile()) {
      const match = matchMemoryCopyPattern(entry.name);
      if (match) await recordFile(fullPath, match.reason, false);
    }
  }
}

/**
 * Directory size/count with an entry cap: the census reports a bundle's bytes without promising to
 * have walked every byte of a multi-gigabyte tree. `entryCount` stops growing at the cap, which is
 * the honest reading the finding's `reason` already carries.
 */
async function cappedDirectoryStats(dir: string, cap: number): Promise<{ size: number; entryCount: number }> {
  let size = 0;
  let entryCount = 0;
  const stack = [dir];
  while (stack.length > 0 && entryCount < cap) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entryCount >= cap) break;
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!entry.isSymbolicLink()) stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const st = await stat(fullPath);
        size += st.size;
        entryCount++;
      } catch {
        // best-effort
      }
    }
  }
  return { size, entryCount };
}
