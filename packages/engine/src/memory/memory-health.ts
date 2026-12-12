/*
FNXC:MemoryBackupShape 2026-12-12-06:40 (RUFU-1162, AC10):
One readout that answers the three memory-health questions at once, because a single file size cannot:
(a) how big is each long-term memory file against its 32 KiB working budget, (b) how far is it from the
48 KiB write ceiling that makes it unwritable for appends, and (c) how much does every retained memory
set hold - managed snapshots AND copies retention does not manage. The intake measured that "14 copies"
is green at 1.2 GB and at 22.4 GB alike because no branch ever asks "how many bytes"; this module is the
answer surface where the byte question is asked.

Every measurement here is DERIVED from the same predicates the production paths use - the per-file write
decision comes from `evaluateLongTermMemoryWrite()` (the predicate `fn_memory_append` refuses on), the
retention sets from `MemoryBackupManager.listBackups()`, the unmanaged census from
`findUnmanagedMemoryCopies()` - so this readout can never disagree with what the engine will actually do.
It emits no run-audit row: the `memory:*` metadata sets are locked closed sets, and a health readout is
a caller surface (CLI, and the maintenance result), not an event.
*/
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  createMemoryBackupManager,
  measureBackupFreeBytes,
  MEMORY_BACKUP_RETENTION_MAX_BYTES,
} from "@fusion/core";
import type { ProjectSettings, TempFsStatfsLike, UnmanagedMemoryCopyFinding } from "@fusion/core";
import {
  MEMORY_LONG_TERM_BYTE_BUDGET,
  evaluateLongTermMemoryWrite,
  type LongTermMemoryWriteDecision,
} from "./memory-budget.js";
import { discoverLongTermMemoryTargets, WRITE_CEILING_PROBE_INCOMING_BYTES } from "./long-term-consolidation.js";

/** One long-term memory file measured against its budget AND its write ceiling (questions a and b). */
export type LongTermMemoryHealthFile = {
  scope: "project" | "agent";
  /** Set for `agent` scope. */
  agentId?: string;
  path: string;
  /** Bytes on disk (0 when the file does not exist yet: an absent file is not a breach). */
  bytes: number;
  /** The working budget every file is measured against (code-owned, never a settings knob). */
  budgetBytes: number;
  /** `bytes / budgetBytes` as a whole percentage. */
  budgetPercent: number;
  /** The production write predicate's decision for the smallest append into this file. */
  writeDecision: LongTermMemoryWriteDecision;
  /** `ceilingBytes - bytes`; negative when the file already sits past the write ceiling. */
  headroomBytes: number;
  /** True when even the smallest append is refused (`file-over-ceiling`): the durable layer is unwritable. */
  writeRefusable: boolean;
};

/** One retained (or unmanaged) memory set with its count and bytes (question c). */
export type MemoryRetentionSetHealth = {
  /** Snapshot filename, or for an unmanaged copy the absolute path. */
  name: string;
  entryCount: number;
  bytes: number;
  /** True for managed snapshot directories; false for copies retention does not manage. */
  managed: boolean;
};

/** The whole answer: three questions, one record, including when there are zero snapshots. */
export type MemoryStorageHealth = {
  rootDir: string;
  /** Resolved managed snapshot root (from `retentionScanRoots()`, never the configured relative field). */
  snapshotRoot: string;
  /** Question (a) + (b): every long-term memory file found by the production discovery. */
  files: LongTermMemoryHealthFile[];
  /** Question (c): managed snapshot sets, newest first, plus unmanaged copies retention never sees. */
  retentionSets: MemoryRetentionSetHealth[];
  /** Unmanaged memory copies outside the declared retention inventory. Reported, never deleted. */
  unmanagedCopies: UnmanagedMemoryCopyFinding[];
  /** True when the bounded census walk hit its entry cap and the list may be incomplete. */
  unmanagedScanTruncated: boolean;
  /** Bytes free on the volume hosting the snapshot root; `null` when statfs could not measure it. */
  freeBytes: number | null;
  /** Retained-set totals across the managed snapshots. */
  retainedBytes: number;
  retainedCount: number;
  /** True when the retained set already exceeds the code-owned byte ceiling (AC6's measure, asked here). */
  overByteCeiling: boolean;
  /** The ceiling itself, so a reader never re-derives it. */
  retentionMaxBytes: number;
};

/**
 * Measure all three memory-health questions for one project. Best-effort by construction: a missing
 * memory tree, an unreadable backup root, or an unmeasurable statfs each degrade to an explicit value
 * (`bytes: 0`, empty lists, `freeBytes: null`) instead of throwing - the readout exists to be readable
 * on a project that has never run a pass.
 */
export async function measureMemoryStorageHealth(params: {
  rootDir: string;
  settings?: Partial<ProjectSettings>;
  /** Injectable statfs probe (same convention as the backup manager); defaults to node:fs.statfsSync. */
  statfs?: (path: string) => TempFsStatfsLike;
}): Promise<MemoryStorageHealth> {
  const fusionDir = join(params.rootDir, ".fusion");
  const manager = createMemoryBackupManager(fusionDir, params.settings, params.statfs ? { statfs: params.statfs } : undefined);

  // (a) + (b): every production-discovered long-term file, measured through the production predicates.
  const files: LongTermMemoryHealthFile[] = [];
  for (const target of discoverLongTermMemoryTargets(params.rootDir)) {
    const bytes = await stat(target.path).then((st) => st.size).catch(() => 0);
    const decision = evaluateLongTermMemoryWrite({
      currentBytes: bytes,
      incomingBytes: WRITE_CEILING_PROBE_INCOMING_BYTES,
      budgetBytes: MEMORY_LONG_TERM_BYTE_BUDGET,
    });
    files.push({
      scope: target.scope,
      ...(target.agentId ? { agentId: target.agentId } : {}),
      path: target.path,
      bytes,
      budgetBytes: MEMORY_LONG_TERM_BYTE_BUDGET,
      budgetPercent: decision.budgetPercent,
      writeDecision: decision,
      headroomBytes: decision.ceilingBytes - bytes,
      writeRefusable: !decision.accepted && decision.refusal === "file-over-ceiling",
    });
  }

  // (c): managed snapshot sets, newest first, with their counts and bytes.
  const backups = await manager.listBackups().catch(() => []);
  const retentionSets: MemoryRetentionSetHealth[] = backups.map((backup) => ({
    name: backup.filename,
    entryCount: backup.entryCount,
    bytes: backup.size,
    managed: true,
  }));

  // (c) continued: the census of copies retention does not manage. Best-effort: a census failure leaves
  // the readout readable rather than throwing away the other two answers.
  const census = await manager.findUnmanagedMemoryCopies().catch(() => null);
  if (census) {
    for (const finding of census.findings) {
      retentionSets.push({ name: finding.path, entryCount: finding.entryCount, bytes: finding.size, managed: false });
    }
  }

  const free = measureBackupFreeBytes(manager.retentionScanRoots().snapshotRoot, params.statfs);
  const retainedBytes = backups.reduce((total, backup) => total + backup.size, 0);

  return {
    rootDir: params.rootDir,
    snapshotRoot: manager.retentionScanRoots().snapshotRoot,
    files,
    retentionSets,
    unmanagedCopies: census?.findings ?? [],
    unmanagedScanTruncated: census?.truncated ?? false,
    freeBytes: "unavailable" in free ? null : free.freeBytes,
    retainedBytes,
    retainedCount: backups.length,
    overByteCeiling: retainedBytes > MEMORY_BACKUP_RETENTION_MAX_BYTES,
    retentionMaxBytes: MEMORY_BACKUP_RETENTION_MAX_BYTES,
  };
}