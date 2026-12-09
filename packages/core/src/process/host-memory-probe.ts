import { getAvailableMemoryInfo } from "./available-memory.js";
import * as fs from "node:fs";

/*
FNXC:HostMemoryProbe 2026-12-08-18:13 (RUFU-460):
The host-pressure readings a dashboard child-exit record needs, read through ONE bounded seam.

Why this module exists: the 28-restart crash-loop episode on the motivating host could not be attributed
after the fact — the supervisor journal and /proc counters were unread from the surviving process, so
"was the host out of memory when the child died?" had no answer. Every reading below is therefore taken
AT RECORD TIME by the supervising parent and written into the durable child-exit record, and the record
states explicitly which readings were NOT measured (null) instead of coercing an unknown to 0.

Closed contract:
  - Every field is `number | null`; null means "not measured", never "zero".
  - Non-Linux hosts answer null for the /proc-derived fields (meminfo/vmstat do not exist there);
    the available-memory field degrades through `getAvailableMemoryInfo` (process.availableMemory()
    first, os.freemem() fallback) and is null only when neither answers a finite value.
  - This module NEVER throws: a failed read is a null field, because a crash record whose probe blew
    up would destroy the record it was meant to enrich.
  - Swap is reported as SwapFree (what a burst could still use), not SwapTotal, and oom_kill is the
    CUMULATIVE kernel counter from /proc/vmstat — a delta between two records is the per-episode
    signal, the raw count is only the baseline.
*/

/** One bounded host-pressure reading. Every member is null when it could not be measured. */
export interface HostMemoryProbeReading {
  /** OS-available memory in bytes (process.availableMemory(), os.freemem() fallback). */
  memAvailableBytes: number | null;
  /** SwapFree from /proc/meminfo in bytes; null off Linux or on read failure. */
  swapFreeBytes: number | null;
  /** Cumulative oom_kill counter from /proc/vmstat; null off Linux or on read failure. */
  oomKills: number | null;
}

/** Injectable seams so tests drive the parser without touching real /proc files. */
export interface HostMemoryProbeDeps {
  /** Reads a file's full contents; defaults to `fs.readFileSync(path, "utf8")`. */
  readFile?: (path: string) => string;
  /** Override the platform answer; defaults to `process.platform`. */
  platform?: string;
}

const MEMINFO_PATH = "/proc/meminfo";
const VMSTAT_PATH = "/proc/vmstat";

/** Parses `SwapFree:       12345 kB` into bytes. Returns null when the key or value is absent/malformed. */
export function parseSwapFreeBytes(meminfoContents: string): number | null {
  const match = /SwapFree:\s+(\d+)\s+kB/.exec(meminfoContents);
  if (!match) return null;
  const kilobytes = Number.parseInt(match[1], 10);
  if (!Number.isFinite(kilobytes) || kilobytes < 0) return null;
  return kilobytes * 1024;
}

/** Parses the `oom_kill <n>` line of /proc/vmstat. Returns null when absent/malformed. */
export function parseOomKillCount(vmstatContents: string): number | null {
  const match = /^oom_kill\s+(\d+)$/m.exec(vmstatContents);
  if (!match) return null;
  const count = Number.parseInt(match[1], 10);
  if (!Number.isFinite(count) || count < 0) return null;
  return count;
}

/**
 * Takes the bounded host-pressure reading. Never throws: every failure mode lands in a null field.
 * The available-memory reading is measured even off Linux (it is not /proc-derived); the two /proc
 * readings are Linux-only by construction and answer null elsewhere.
 */
export function readHostMemoryProbe(deps: HostMemoryProbeDeps = {}): HostMemoryProbeReading {
  const readFile = deps.readFile ?? ((filePath: string) => fs.readFileSync(filePath, "utf8"));
  const platform = deps.platform ?? process.platform;

  let memAvailableBytes: number | null = null;
  try {
    const reading = getAvailableMemoryInfo();
    if (Number.isFinite(reading.bytes) && reading.bytes > 0) {
      memAvailableBytes = reading.bytes;
    }
  } catch {
    memAvailableBytes = null;
  }

  let swapFreeBytes: number | null = null;
  let oomKills: number | null = null;
  if (platform === "linux") {
    try {
      swapFreeBytes = parseSwapFreeBytes(readFile(MEMINFO_PATH));
    } catch {
      swapFreeBytes = null;
    }
    try {
      oomKills = parseOomKillCount(readFile(VMSTAT_PATH));
    } catch {
      oomKills = null;
    }
  }

  return { memAvailableBytes, swapFreeBytes, oomKills };
}