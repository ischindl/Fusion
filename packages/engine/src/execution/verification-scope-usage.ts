/**
 * Verification scope usage — measured CPU/RAM of a bounded verification's transient scope.
 *
 * FNXC:VerificationScopeUsage 2026-12-12-18:00:
 * RUFU-968 lane A. A bounded verification's result line has always shown only what was ASKED FOR
 * (CPUQuota/weight/MemoryMax); the operator could not see what the run actually consumed. At the
 * supervised child's close path — the one point where the transient systemd scope's cgroup may
 * still be readable — this module reads `<procRoot>/<pid>/cgroup`, takes the cgroup v2 unified
 * line (`0::/<path>`), and reads that cgroup's `cpu.stat` (`usage_usec`) plus `memory.peak`
 * (`memory.current` only as an explicit fallback).
 *
 * Measurement contract (all clauses are requirements, not suggestions):
 * - Refuse and return undefined when the pid is unusable, the cgroup file is missing or
 *   unparseable, the path is the root `/`, or the last path component is not a `.scope` unit:
 *   a shared user slice's `usage_usec` is everyone's, not this run's, so reporting it would be
 *   a false measurement.
 * - The function is try/catch-total: it never throws, never signals a process, and never waits.
 *   A host without a readable scope (no systemd user manager, cgroup v1, container without the
 *   files) degrades to honest absence — an unmeasured run is never an error.
 * - An unmeasured quantity is absent, never zero: every sample field is optional and an empty
 *   sample is indistinguishable from undefined at the call site.
 * - Filesystem roots and the read function are injectable (the orphaned-git-child-reaper seam
 *   style): production reads /proc and the cgroup mount; tests inject fakes and nothing here
 *   ever is real in a test.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** One measured (or partially measured) scope consumption sample. Every field is optional. */
export interface VerificationScopeUsageSample {
  /** cpu.stat `usage_usec`: total CPU microseconds consumed by the scope. */
  cpuUsageUsec?: number;
  /** Peak memory bytes: `memory.peak`, or the `memory.current` fallback when peak is absent. */
  peakMemoryBytes?: number;
  /**
   * Wall-clock duration of the run, set by the CALLER (not by the reader) so the sample is
   * self-contained for average-share derivation and formatting.
   */
  durationMs?: number;
}

/** Injectable filesystem roots and read function; defaults are the real host paths. */
export interface VerificationScopeUsageReaderDeps {
  /** Process-table root (default `/proc`). */
  procRoot?: string;
  /** Cgroup v2 mount root (default `/sys/fs/cgroup`). */
  cgroupRoot?: string;
  /** Synchronous file read returning the content, or undefined when unreadable. */
  readFile?: (filePath: string) => string | undefined;
}

/** Synchronous reader shape: a pid in, a sample (or honest absence) out. Never throws. */
export type VerificationScopeUsageReader = (
  pid: number | undefined,
  deps?: VerificationScopeUsageReaderDeps,
) => VerificationScopeUsageSample | undefined;

const DEFAULT_PROC_ROOT = "/proc";
const DEFAULT_CGROUP_ROOT = "/sys/fs/cgroup";

function defaultReadFile(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Extract the cgroup v2 unified path from a `/proc/<pid>/cgroup` body. Only the `0::` line is
 * accepted: cgroup v1 bodies carry controller-specific lines and no unified line, so a v1 host
 * degrades to absence rather than reporting a controller path that is not this run's scope.
 */
function parseUnifiedCgroupPath(content: string): string | undefined {
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("0::")) continue;
    const unifiedPath = line.slice("0::".length);
    return unifiedPath.length > 0 ? unifiedPath : undefined;
  }
  return undefined;
}

/**
 * The refusal rule that keeps the measurement honest: the root path and any non-`.scope` leaf
 * unit (a shared slice) belong to everyone, so its numbers must never be reported as this
 * run's consumption.
 */
function isTransientScopePath(cgroupPath: string): boolean {
  if (cgroupPath === "/" || cgroupPath === "") return false;
  const leaf = cgroupPath.split("/").filter((segment) => segment.length > 0).pop();
  return leaf !== undefined && leaf.endsWith(".scope");
}

/** Parse the `usage_usec <n>` line of a cgroup v2 `cpu.stat` body. */
function parseUsageUsec(content: string): number | undefined {
  const match = content.match(/^usage_usec\s+(\d+)\s*$/m);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

/** Parse a single-integer bytes body (`memory.peak`, `memory.current`). */
function parseMemoryBytes(content: string): number | undefined {
  const match = content.trim().match(/^(\d+)$/);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Read the measured consumption of the transient scope a verification ran in. Returns undefined
 * (honest absence) for every unusable input; an empty-but-present sample is never returned, so
 * an empty measurement is indistinguishable from unmeasured at the call site.
 */
export function readVerificationScopeUsage(
  pid: number | undefined,
  deps: VerificationScopeUsageReaderDeps = {},
): VerificationScopeUsageSample | undefined {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return undefined;
  const readFile = deps.readFile ?? defaultReadFile;
  const procRoot = deps.procRoot ?? DEFAULT_PROC_ROOT;
  const cgroupRoot = deps.cgroupRoot ?? DEFAULT_CGROUP_ROOT;
  try {
    const cgroupContent = readFile(path.join(procRoot, String(pid), "cgroup"));
    if (cgroupContent === undefined) return undefined;
    const cgroupPath = parseUnifiedCgroupPath(cgroupContent);
    if (cgroupPath === undefined || !isTransientScopePath(cgroupPath)) return undefined;

    const sample: VerificationScopeUsageSample = {};
    const cpuStat = readFile(path.join(cgroupRoot, cgroupPath, "cpu.stat"));
    if (cpuStat !== undefined) {
      const usageUsec = parseUsageUsec(cpuStat);
      if (usageUsec !== undefined) sample.cpuUsageUsec = usageUsec;
    }
    const peakRaw = readFile(path.join(cgroupRoot, cgroupPath, "memory.peak"));
    const peakBytes = peakRaw !== undefined ? parseMemoryBytes(peakRaw) : undefined;
    if (peakBytes !== undefined) {
      sample.peakMemoryBytes = peakBytes;
    } else {
      // Explicit fallback: `memory.current` is a CURRENT value, reported only because the
      // spec allows it in place of a missing peak — never fabricated, never both missing.
      const currentRaw = readFile(path.join(cgroupRoot, cgroupPath, "memory.current"));
      const currentBytes = currentRaw !== undefined ? parseMemoryBytes(currentRaw) : undefined;
      if (currentBytes !== undefined) sample.peakMemoryBytes = currentBytes;
    }
    return Object.keys(sample).length > 0 ? sample : undefined;
  } catch {
    // Try/catch-total: a throwing injected reader (or any unexpected fs fault) is absence.
    return undefined;
  }
}

/**
 * Derived average share of one core, as an integer percent. Returns undefined when either
 * input is missing, non-finite, or non-positive — the number that makes the declared quota and
 * the measured cost comparable on one line is never invented.
 */
export function deriveAverageCpuPercent(
  cpuUsageUsec: number | undefined,
  durationMs: number | undefined,
): number | undefined {
  if (cpuUsageUsec === undefined || durationMs === undefined) return undefined;
  if (!Number.isFinite(cpuUsageUsec) || !Number.isFinite(durationMs)) return undefined;
  if (cpuUsageUsec < 0 || durationMs <= 0) return undefined;
  return Math.round((cpuUsageUsec / 1_000_000) / (durationMs / 1_000) * 100);
}

/**
 * Compact operator-facing suffix rendering only the fields the sample actually has:
 * `measured: cpu=12.4s avg=58% peak=412MiB`. Returns undefined when the sample has no usable
 * field at all, so the caller's note stays byte-identical to the declared-only line.
 */
export function formatVerificationScopeUsageSuffix(
  sample: VerificationScopeUsageSample | undefined,
): string | undefined {
  if (!sample) return undefined;
  const parts: string[] = [];
  if (sample.cpuUsageUsec !== undefined) {
    parts.push(`cpu=${(sample.cpuUsageUsec / 1_000_000).toFixed(1)}s`);
    const avg = deriveAverageCpuPercent(sample.cpuUsageUsec, sample.durationMs);
    if (avg !== undefined) parts.push(`avg=${avg}%`);
  }
  if (sample.peakMemoryBytes !== undefined) {
    parts.push(`peak=${Math.round(sample.peakMemoryBytes / (1024 * 1024))}MiB`);
  }
  if (parts.length === 0) return undefined;
  return `measured: ${parts.join(" ")}`;
}