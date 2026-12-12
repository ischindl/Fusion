/*
FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
Memory-snapshot retention was a COPY COUNT (default 14) and nothing else. Measured consequence
(2026-11-22 and 2026-11-29/12-04 intakes, CEO decision 2026-11-29-2140Z: the shape is the measure,
absolute GB is a trend trigger only): a whole-tree snapshot measured 1.6 GB when the memory trees were
that size and ~84-86 MB (1234-1967 files) after they shrank, so the same count of 14 bounded a
22.4 GB retained set in one era and ~1.2 GB in the next, and NO branch ever asked "how many bytes".
A count-only bound is green in both cases, which is the defect. Two numeric ceilings join the count,
both code-owned constants in the `MEMORY_LONG_TERM_BYTE_BUDGET` tradition (invariant 7 of
docs/memory-plugin-contract.md: a knob would hand the escape hatch back to the component that just
proved it cannot self-limit):

- `MEMORY_BACKUP_RETENTION_MAX_BYTES` bounds the total size of the retained set. Sized from the
  2026-11-29/12-04 measurement (~84-86 MB per whole-tree copy): 1 GiB binds at roughly 12 copies,
  i.e. BEFORE the default count of 14 for current-size snapshots, and immediately for the historical
  1.6 GB copies (one copy already exceeds it).
- `MEMORY_BACKUP_MIN_FREE_BYTES` is the free-space floor on the volume hosting the backup directory
  BEFORE any bytes are copied. Measured trend 2026-12-12: 102G free / 95 % on the operator volume;
  the reserve is what turns "the first failing backup on a full disk stops consolidation silently"
  into a named refusal before the copy starts.

A preflight that cannot MEASURE is a refusal, never a silent pass: a `statfs` that throws or a
reading without usable block fields reports `statfs-unavailable` rather than falling through to
"copy anyway".
*/
import { statfsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { TempFsStatfsLike } from "../temp-fs-diagnostics.js";

/**
 * The ceiling for the total size of the retained snapshot set, in bytes.
 *
 * The count retention (`memoryBackupRetention`, default 14) stays as a FLOOR beside this ceiling:
 * a set that satisfies both is kept; a set over either is evicted oldest-first. See the module note
 * for the measurement that sized it.
 */
export const MEMORY_BACKUP_RETENTION_MAX_BYTES = 1024 * 1024 * 1024; // 1 GiB

/**
 * The floor of free space required on the volume hosting the backup directory before ANY bytes are
 * written. Below it a create refuses with `insufficient-free-space` instead of failing mid-copy with
 * an indistinguishable ENOSPC.
 */
export const MEMORY_BACKUP_MIN_FREE_BYTES = 512 * 1024 * 1024; // 512 MiB

/**
 * Machine-stable refusal token. ONE exported literal consumed by the error text, the CLI output, the
 * automation output, and the tests, so no second copy of the sentence can drift. Never reword it.
 */
export const MEMORY_BACKUP_REFUSAL_TOKEN = "memory-backup-refused-disk-space";

/**
 * Headroom (percent) applied to the incoming snapshot's estimated bytes in the projection, so an
 * under-estimate becomes a refusal rather than a full disk.
 */
export const MEMORY_BACKUP_PROJECTION_SAFETY_PERCENT = 10;

/** The closed reason set a capacity refusal may carry. A refusal can only name what the docs list. */
export type MemoryBackupCapacityReason =
  | "retention-over-bytes"
  | "insufficient-free-space"
  | "statfs-unavailable";

/**
 * The typed refusal the backup manager throws when the preflight fails. The engine's maintenance
 * loop maps this class (by identity, never by message matching) to the `disk-space` consolidation
 * stage, and `runMemoryBackupCommand` carries its message - which always contains
 * {@link MEMORY_BACKUP_REFUSAL_TOKEN} - into its output for the CLI and the automation arms.
 */
export class MemoryBackupCapacityRefusalError extends Error {
  readonly reason: MemoryBackupCapacityReason;

  constructor(reason: MemoryBackupCapacityReason, detail: string) {
    super(`Memory backup refused (${MEMORY_BACKUP_REFUSAL_TOKEN}) [${reason}]: ${detail}`);
    this.name = "MemoryBackupCapacityRefusalError";
    this.reason = reason;
  }
}

/** A capacity preflight verdict. `ok: false` carries exactly one closed reason. */
export type MemoryBackupCapacityVerdict =
  | {
      ok: true;
      /** Projected retained-set bytes after the next create-then-prune cycle, headroom included. */
      projectedBytes: number;
      /** Free bytes measured on the volume hosting the backup directory. */
      freeBytes: number;
      /** The path the statfs reading was actually taken from (may be an ancestor of the target). */
      probedPath: string;
    }
  | {
      ok: false;
      reason: MemoryBackupCapacityReason;
      /** Operator-facing sentence; always contains {@link MEMORY_BACKUP_REFUSAL_TOKEN}. */
      message: string;
      /** Bytes the projection measured, when the refusal is byte-shaped. */
      projectedBytes?: number;
      /** Free bytes measured, when the refusal is free-space-shaped. */
      freeBytes?: number;
    };

/*
FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
The projection is NOT a naive sum of what exists now. It is the retained set AFTER the next
create-then-prune cycle: the incoming snapshot (with its safety headroom) joins, and the byte
ceiling evicts oldest-first - the same order `cleanupOldBackups` uses - down to the one newest copy
that the `keep >= 1` guard forbids collecting. `existingEntryCount` is present for exactly the
reason `entryCount` already exists on `MemoryBackupInfo`: a count-only estimate cannot tell a
1.6 GB copy from a 1.2 GB set, and `fs.statfs` answers blocks rather than bytes. When the caller
supplies per-snapshot sizes (`retainedSizesOldestFirst`, which the manager always has from
`listBackups`), the eviction is simulated; without them the estimate degrades to the headroom-
adjusted sum, which is the honest upper bound.

Pure and injectable on purpose: a real 1.6 GB snapshot in CI would break the standing rule against
slow tests.
*/
export function estimateProjectedRetentionBytes(params: {
  /** Total bytes currently held by the retained set. */
  retainedBytes: number;
  /** Estimated bytes of the snapshot about to be created (the source tree, measured before the copy). */
  incomingBytes: number;
  /** The count the set will have after the incoming snapshot joins. */
  projectedEntryCount: number;
  /** The count the set has now; kept for callers that only have totals. */
  existingEntryCount: number;
  /** Headroom percent applied to `incomingBytes`; defaults to {@link MEMORY_BACKUP_PROJECTION_SAFETY_PERCENT}. */
  safetyPercent?: number;
  /** Per-snapshot bytes, OLDEST first. Present whenever the caller has it; enables the eviction simulation. */
  retainedSizesOldestFirst?: number[];
}): number {
  const safetyPercent = params.safetyPercent ?? MEMORY_BACKUP_PROJECTION_SAFETY_PERCENT;
  const incomingWithHeadroom = Math.ceil(params.incomingBytes * (1 + safetyPercent / 100));

  if (params.retainedSizesOldestFirst !== undefined) {
    const sizes = [...params.retainedSizesOldestFirst, incomingWithHeadroom];
    let sum = sizes.reduce((total, size) => total + size, 0);
    // Evict oldest-first while over the ceiling, never below the single newest copy the
    // `keep >= 1` guard protects - the same shape `cleanupOldBackups` enforces after a create.
    while (sizes.length > 1 && sum > MEMORY_BACKUP_RETENTION_MAX_BYTES) {
      sum -= sizes.shift()!;
    }
    return sum;
  }

  return params.retainedBytes + incomingWithHeadroom;
}

/**
 * Free bytes on the volume hosting `targetPath`, measured with an injectable `statfs` (default
 * `node:fs.statfsSync`). The ancestor walk copies the PATTERN of `probeTempFs()` in
 * `temp-fs-diagnostics.ts` (deliberately not imported - that function is private and its job is a
 * different verdict): a backup directory that does not exist yet answers ENOENT, and reporting that
 * as "no space" would refuse every first backup on a fresh project.
 *
 * Free bytes convert via `bsize * bavail` (bytes available to an unprivileged writer), falling back
 * to `frsize * bfree` when `bavail` is undefined. A reading with neither pair, or a probe that
 * throws at every level, is UNMEASURABLE - reported as `statfs-unavailable`, never as a number.
 */
export function measureBackupFreeBytes(
  targetPath: string,
  statfs?: (path: string) => TempFsStatfsLike,
): { freeBytes: number; probedPath: string } | { unavailable: true; probedPath: string } {
  const probe = statfs ?? ((path: string) => statfsSync(path) as TempFsStatfsLike);
  let current = resolve(targetPath);
  let lastProbed = current;
  // Bounded ancestor walk: the backup directory, its parents, up to the filesystem root. The bound
  // keeps a pathological path from turning the preflight into a walk of the whole tree.
  for (let depth = 0; depth < 32; depth++) {
    lastProbed = current;
    try {
      const stats = probe(current);
      const bsize = typeof stats.bsize === "number" && Number.isFinite(stats.bsize) ? stats.bsize : undefined;
      const bavail = typeof stats.bavail === "number" && Number.isFinite(stats.bavail) ? stats.bavail : undefined;
      const frsize = typeof stats.frsize === "number" && Number.isFinite(stats.frsize) ? stats.frsize : undefined;
      const bfree = typeof stats.bfree === "number" && Number.isFinite(stats.bfree) ? stats.bfree : undefined;
      const fromBavail = bsize !== undefined && bavail !== undefined ? bsize * bavail : undefined;
      const fromBfree = frsize !== undefined && bfree !== undefined ? frsize * bfree : undefined;
      const freeBytes = fromBavail ?? fromBfree;
      if (freeBytes !== undefined) return { freeBytes, probedPath: current };
      return { unavailable: true, probedPath: current };
    } catch {
      // Not this level (ENOENT on a not-yet-created path, or a hostile fs): climb.
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return { unavailable: true, probedPath: lastProbed };
}

function refusalMessage(
  reason: MemoryBackupCapacityReason,
  detail: string,
): string {
  return `Memory backup refused (${MEMORY_BACKUP_REFUSAL_TOKEN}) [${reason}]: ${detail}`;
}

/**
 * The full preflight: free space on the hosting volume, then the post-eviction byte projection.
 * Runs BEFORE any copying; a failure here writes nothing. Every refusal is identifiable in three
 * places by construction: the closed `reason`, the shared {@link MEMORY_BACKUP_REFUSAL_TOKEN} in the
 * message, and (in the manager) the `disk-space` consolidation stage on the engine side.
 */
export function preflightMemoryBackupCapacity(params: {
  /** Resolved absolute path of the backup directory (from `getBackupDirPath()`, never the relative field). */
  backupDirPath: string;
  retainedBytes: number;
  retainedSizesOldestFirst?: number[];
  existingEntryCount: number;
  incomingBytes: number;
  statfs?: (path: string) => TempFsStatfsLike;
}): MemoryBackupCapacityVerdict {
  const free = measureBackupFreeBytes(params.backupDirPath, params.statfs);
  if ("unavailable" in free) {
    return {
      ok: false,
      reason: "statfs-unavailable",
      message: refusalMessage(
        "statfs-unavailable",
        `free space on the volume hosting ${params.backupDirPath} could not be measured ` +
          `(probe refused at ${free.probedPath}); a preflight that cannot measure is a refusal, not a pass`,
      ),
    };
  }
  if (free.freeBytes < MEMORY_BACKUP_MIN_FREE_BYTES) {
    return {
      ok: false,
      reason: "insufficient-free-space",
      freeBytes: free.freeBytes,
      message: refusalMessage(
        "insufficient-free-space",
        `volume hosting ${params.backupDirPath} has ${free.freeBytes} bytes free ` +
          `(probed at ${free.probedPath}), below the ${MEMORY_BACKUP_MIN_FREE_BYTES}-byte reserve; ` +
          `no snapshot bytes were written`,
      ),
    };
  }

  const projectedBytes = estimateProjectedRetentionBytes({
    retainedBytes: params.retainedBytes,
    incomingBytes: params.incomingBytes,
    projectedEntryCount: params.existingEntryCount + 1,
    existingEntryCount: params.existingEntryCount,
    ...(params.retainedSizesOldestFirst !== undefined
      ? { retainedSizesOldestFirst: params.retainedSizesOldestFirst }
      : {}),
  });
  if (projectedBytes > MEMORY_BACKUP_RETENTION_MAX_BYTES) {
    return {
      ok: false,
      reason: "retention-over-bytes",
      projectedBytes,
      freeBytes: free.freeBytes,
      message: refusalMessage(
        "retention-over-bytes",
        `the retained snapshot set would project to ${projectedBytes} bytes after eviction ` +
          `(ceiling ${MEMORY_BACKUP_RETENTION_MAX_BYTES}); even the newest copy alone exceeds the ` +
          `ceiling, so retention cannot bound it and no snapshot bytes were written`,
      ),
    };
  }

  return { ok: true, projectedBytes, freeBytes: free.freeBytes, probedPath: free.probedPath };
}

/**
 * True when an arbitrary error is a capacity refusal produced by this module.
 *
 * The `instanceof` arm is the primary test; the name-plus-token arm survives a duplicated module
 * realm (the engine consumes `@fusion/core` through its built bundle, so a second copy of this class
 * can exist in one process). The token is the machine-stable literal, so the fallback still cannot
 * be spoofed by an unrelated error that merely carries the class name.
 */
export function isMemoryBackupCapacityRefusal(error: unknown): error is MemoryBackupCapacityRefusalError {
  if (error instanceof MemoryBackupCapacityRefusalError) return true;
  return (
    error instanceof Error &&
    error.name === "MemoryBackupCapacityRefusalError" &&
    error.message.includes(MEMORY_BACKUP_REFUSAL_TOKEN)
  );
}

/**
 * Build the typed refusal a caller throws when a preflight verdict failed. The verdict's own message
 * is decomposed back into reason + detail so the thrown error carries the token exactly once and the
 * engine can map it by class identity, never by message matching.
 */
export function memoryBackupCapacityRefusalError(
  verdict: Exclude<MemoryBackupCapacityVerdict, { ok: true }>,
): MemoryBackupCapacityRefusalError {
  const prefix = `Memory backup refused (${MEMORY_BACKUP_REFUSAL_TOKEN}) [${verdict.reason}]: `;
  const detail = verdict.message.startsWith(prefix) ? verdict.message.slice(prefix.length) : verdict.message;
  return new MemoryBackupCapacityRefusalError(verdict.reason, detail);
}
