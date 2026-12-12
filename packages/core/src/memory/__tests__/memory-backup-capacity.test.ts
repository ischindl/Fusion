import { describe, expect, it } from "vitest";
import {
  MEMORY_BACKUP_MIN_FREE_BYTES,
  MEMORY_BACKUP_PROJECTION_SAFETY_PERCENT,
  MEMORY_BACKUP_REFUSAL_TOKEN,
  MEMORY_BACKUP_RETENTION_MAX_BYTES,
  MemoryBackupCapacityRefusalError,
  estimateProjectedRetentionBytes,
  isMemoryBackupCapacityRefusal,
  measureBackupFreeBytes,
  preflightMemoryBackupCapacity,
} from "../memory-backup-capacity.js";
import type { TempFsStatfsLike } from "../../temp-fs-diagnostics.js";

/*
 * FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
 * These cases own the pure arithmetic of the byte bounds AC6 and the free-space preflight AC4:
 * the projection is not a naive sum, the ceiling binds in BYTES while a count bound stays green,
 * free bytes convert via `bsize * bavail` with an `frsize * bfree` fallback, and a statfs that
 * cannot measure is a named refusal rather than a silent pass. No filesystem I/O: every statfs is
 * injected, so no case can stall CI and no case touches a real project.
 */

const MB = 1024 * 1024;
const GB = 1024 * MB;

function okStatfs(freeBytes: number): (path: string) => TempFsStatfsLike {
  return () => ({ bsize: 4096, bavail: freeBytes / 4096, frsize: 4096, bfree: freeBytes / 4096 });
}

function ampleSpace(): (path: string) => TempFsStatfsLike {
  return okStatfs(100 * GB);
}

describe("estimateProjectedRetentionBytes", () => {
  it("is not a naive sum: same count, 10 MB copies stay whole while 1.6 GB copies evict", () => {
    const small = [10 * MB, 10 * MB, 10 * MB, 10 * MB];
    const large = [1.6 * GB, 1.6 * GB, 1.6 * GB, 1.6 * GB];

    const smallProjection = estimateProjectedRetentionBytes({
      retainedBytes: small.reduce((a, b) => a + b, 0),
      incomingBytes: 10 * MB,
      projectedEntryCount: 5,
      existingEntryCount: 4,
      retainedSizesOldestFirst: small,
    });
    const largeProjection = estimateProjectedRetentionBytes({
      retainedBytes: large.reduce((a, b) => a + b, 0),
      incomingBytes: 1.6 * GB,
      projectedEntryCount: 5,
      existingEntryCount: 4,
      retainedSizesOldestFirst: large,
    });

    // Same entry count on both sides; the byte bound must produce different answers. The incoming
    // copy carries its safety headroom, so the small projection is 4x10 MB plus the headroomed
    // incoming copy - not the naive 50 MB.
    expect(smallProjection).toBe(4 * 10 * MB + Math.ceil(10 * MB * (1 + MEMORY_BACKUP_PROJECTION_SAFETY_PERCENT / 100)));
    // 8 GB total: evict oldest-first until at or under the ceiling, never below the newest copy.
    expect(largeProjection).toBeGreaterThan(MEMORY_BACKUP_RETENTION_MAX_BYTES);
    expect(largeProjection).toBeLessThanOrEqual(1.6 * GB * 1.1 + 1);
    expect(smallProjection).not.toBe(largeProjection);
  });

  it("includes the incoming snapshot with its safety headroom and excludes what eviction removes", () => {
    // Two 600 MB copies plus a 600 MB incoming: 1.8 GB raw, over the 1 GiB ceiling.
    // Eviction (oldest first, keep >= 1) must leave the NEWEST copy plus the incoming one when
    // that fits, and only the incoming one when it does not.
    const retained = [600 * MB, 600 * MB];
    const projection = estimateProjectedRetentionBytes({
      retainedBytes: retained.reduce((a, b) => a + b, 0),
      incomingBytes: 100 * MB,
      projectedEntryCount: 3,
      existingEntryCount: 2,
      retainedSizesOldestFirst: retained,
    });
    // 600 + 600 + 110 (headroom) = 1.31 GB raw > 1 GiB; evict the oldest 600 MB -> 710 MB fits.
    expect(projection).toBe(600 * MB + Math.ceil(100 * MB * 1.1));
    expect(projection).toBeLessThanOrEqual(MEMORY_BACKUP_RETENTION_MAX_BYTES);

    // The headroom is applied to the incoming bytes only, at the documented default.
    const withHeadspace = estimateProjectedRetentionBytes({
      retainedBytes: 0,
      incomingBytes: 1000,
      projectedEntryCount: 1,
      existingEntryCount: 0,
    });
    expect(withHeadspace).toBe(Math.ceil(1000 * (1 + MEMORY_BACKUP_PROJECTION_SAFETY_PERCENT / 100)));
  });

  it("degrades to the headroom-adjusted sum when per-entry sizes are absent", () => {
    const projection = estimateProjectedRetentionBytes({
      retainedBytes: 3 * GB,
      incomingBytes: 0,
      projectedEntryCount: 14,
      existingEntryCount: 14,
    });
    expect(projection).toBe(3 * GB);
  });

  it("never evicts below the single newest copy", () => {
    const projection = estimateProjectedRetentionBytes({
      retainedBytes: 2 * GB,
      incomingBytes: 0,
      projectedEntryCount: 2,
      existingEntryCount: 2,
      // One OLD 2 GB copy plus one incoming copy: the old one is evictable, the incoming (newest)
      // one is what the `keep >= 1` guard protects, so the projection lands on the incoming bytes.
      retainedSizesOldestFirst: [2 * GB],
    });
    expect(projection).toBe(Math.ceil(0 * (1 + MEMORY_BACKUP_PROJECTION_SAFETY_PERCENT / 100)));

    // With a non-zero incoming copy the guard keeps IT and collects the old one only.
    const kept = estimateProjectedRetentionBytes({
      retainedBytes: 2 * GB,
      incomingBytes: 500 * MB,
      projectedEntryCount: 2,
      existingEntryCount: 1,
      retainedSizesOldestFirst: [2 * GB],
    });
    expect(kept).toBe(Math.ceil(500 * MB * 1.1));
  });
});

describe("measureBackupFreeBytes", () => {
  it("converts free bytes via bsize * bavail", () => {
    const reading = measureBackupFreeBytes("/any/path", okStatfs(7 * GB));
    expect(reading).toEqual({ freeBytes: 7 * GB, probedPath: "/any/path" });
  });

  it("falls back to frsize * bfree when bavail is undefined", () => {
    const reading = measureBackupFreeBytes("/any/path", () => ({ bsize: 4096, frsize: 512, bfree: 2048 }));
    expect(reading).toEqual({ freeBytes: 512 * 2048, probedPath: "/any/path" });
  });

  it("walks ancestors when the literal path is unmeasurable (a fresh backup dir answers ENOENT)", () => {
    let calls = 0;
    const reading = measureBackupFreeBytes("/repo/.fusion/backups/memory", (path) => {
      calls++;
      if (path === "/repo/.fusion/backups/memory" || path === "/repo/.fusion/backups" || path === "/repo/.fusion") {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return okStatfs(3 * GB)(path);
    });
    expect(reading).toEqual({ freeBytes: 3 * GB, probedPath: "/repo" });
    expect(calls).toBe(4);
  });

  it("reports unavailable, never a number, when every level throws", () => {
    const reading = measureBackupFreeBytes("/repo/.fusion/backups/memory", () => {
      throw new Error("statfs unsupported");
    });
    expect("unavailable" in reading).toBe(true);
  });

  it("reports unavailable when the reading carries no usable block fields", () => {
    const reading = measureBackupFreeBytes("/any/path", () => ({ files: 10, ffree: 5 }));
    expect("unavailable" in reading).toBe(true);
  });
});

describe("preflightMemoryBackupCapacity", () => {
  it("passes when space is ample and the projection fits the ceiling", () => {
    const verdict = preflightMemoryBackupCapacity({
      backupDirPath: "/repo/.fusion/backups/memory",
      retainedBytes: 200 * MB,
      retainedSizesOldestFirst: [200 * MB],
      existingEntryCount: 1,
      incomingBytes: 90 * MB,
      statfs: ampleSpace(),
    });
    expect(verdict.ok).toBe(true);
  });

  it("refuses with retention-over-bytes while a COUNT bound alone would have passed", () => {
    // 7 copies at 160 MB plus a 200 MB incoming: 1.32 GB raw, comfortably under any count bound of
    // 14, over the 1 GiB ceiling even after evicting every older copy (the newest alone would
    // measure 220 MB with headroom, but the projection keeps whatever fits UNDER the ceiling and
    // reports the residue only when even the newest copy cannot). Here eviction converges, so the
    // honest refusal shape is the single-copy-over-ceiling case below; this case proves the
    // projection, not a sum, drives the verdict.
    const sizes = Array.from({ length: 7 }, () => 160 * MB);
    const verdict = preflightMemoryBackupCapacity({
      backupDirPath: "/repo/.fusion/backups/memory",
      retainedBytes: sizes.reduce((a, b) => a + b, 0),
      retainedSizesOldestFirst: sizes,
      existingEntryCount: 7,
      incomingBytes: 200 * MB,
      statfs: ampleSpace(),
    });
    // 7x160 + 200x1.1 = 1.34 GB raw; evict oldest-first under the ceiling: converges, so this
    // preflight PASSES and the projection is the post-eviction set, not the naive sum.
    expect(verdict.ok).toBe(true);

    // The decisive case: the INCOMING whole-tree copy alone (1.6 GB, the historical tree size)
    // exceeds the ceiling, so no eviction can bound the set - the newest copy is uncollectable by
    // the `keep >= 1` guard. The count bound (1 of 14) is green here; the byte bound must refuse.
    const stuck = preflightMemoryBackupCapacity({
      backupDirPath: "/repo/.fusion/backups/memory",
      retainedBytes: 0,
      retainedSizesOldestFirst: [],
      existingEntryCount: 0,
      incomingBytes: 1.6 * GB,
      statfs: ampleSpace(),
    });
    expect(stuck.ok).toBe(false);
    if (!stuck.ok) {
      expect(stuck.reason).toBe("retention-over-bytes");
      expect(stuck.message).toContain(MEMORY_BACKUP_REFUSAL_TOKEN);
    }
  });

  it("refuses with insufficient-free-space below the reserve and writes nothing", () => {
    const verdict = preflightMemoryBackupCapacity({
      backupDirPath: "/repo/.fusion/backups/memory",
      retainedBytes: 0,
      existingEntryCount: 0,
      incomingBytes: 10 * MB,
      statfs: okStatfs(256 * MB),
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.reason).toBe("insufficient-free-space");
      expect(verdict.freeBytes).toBe(256 * MB);
      expect(verdict.message).toContain(MEMORY_BACKUP_REFUSAL_TOKEN);
    }
  });

  it("refuses with statfs-unavailable rather than passing when the probe cannot measure", () => {
    const verdict = preflightMemoryBackupCapacity({
      backupDirPath: "/repo/.fusion/backups/memory",
      retainedBytes: 0,
      existingEntryCount: 0,
      incomingBytes: 10 * MB,
      statfs: () => {
        throw new Error("statfs unsupported on this volume");
      },
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.reason).toBe("statfs-unavailable");
      expect(verdict.message).toContain(MEMORY_BACKUP_REFUSAL_TOKEN);
    }
  });

  it("names exactly one closed reason per refusal and carries the token in the message", () => {
    const cases = [
      preflightMemoryBackupCapacity({
        backupDirPath: "/r", retainedBytes: 0, existingEntryCount: 0, incomingBytes: 2 * GB,
        statfs: ampleSpace(),
      }),
      preflightMemoryBackupCapacity({
        backupDirPath: "/r", retainedBytes: 0, existingEntryCount: 0, incomingBytes: 1,
        statfs: okStatfs(1),
      }),
      preflightMemoryBackupCapacity({
        backupDirPath: "/r", retainedBytes: 0, existingEntryCount: 0, incomingBytes: 1,
        statfs: () => { throw new Error("nope"); },
      }),
    ];
    const reasons = new Set(cases.flatMap((v) => (v.ok ? [] : [v.reason])));
    expect(reasons).toEqual(new Set(["retention-over-bytes", "insufficient-free-space", "statfs-unavailable"]));
    for (const verdict of cases) {
      if (!verdict.ok) expect(verdict.message).toContain(MEMORY_BACKUP_REFUSAL_TOKEN);
    }
  });
});

describe("MemoryBackupCapacityRefusalError", () => {
  it("carries the closed reason and the shared token in its message", () => {
    const error = new MemoryBackupCapacityRefusalError("insufficient-free-space", "detail");
    expect(error.reason).toBe("insufficient-free-space");
    expect(error.message).toContain(MEMORY_BACKUP_REFUSAL_TOKEN);
    expect(isMemoryBackupCapacityRefusal(error)).toBe(true);
    expect(isMemoryBackupCapacityRefusal(new Error("disk full"))).toBe(false);
  });

  it("survives a duplicated module realm via the name-plus-token fallback", () => {
    // A second copy of the class (different realm) still answers true: the machine-stable token is
    // the discriminator, never the class identity alone.
    const alien = new Error(`Memory backup refused (${MEMORY_BACKUP_REFUSAL_TOKEN}) [backup]: x`);
    alien.name = "MemoryBackupCapacityRefusalError";
    expect(isMemoryBackupCapacityRefusal(alien)).toBe(true);
    // A plain ENOSPC without the token is NOT a capacity refusal - the engine maps it separately.
    const enospc = new Error("ENOSPC: no space left on device");
    expect(isMemoryBackupCapacityRefusal(enospc)).toBe(false);
  });
});
