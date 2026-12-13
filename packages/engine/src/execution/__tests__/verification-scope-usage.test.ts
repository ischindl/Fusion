/**
 * RUFU-968 Step 1 — scope-usage reader tests.
 *
 * FNXC:VerificationScopeUsage 2026-12-12-18:00:
 * Every filesystem dependency is injected (fake roots + fake readFile), so no test touches a
 * real /proc, waits, or spawns anything — the Standing Rule on slow tests holds by construction.
 * The refusal arms (root path, non-.scope leaf, v1 body, throwing reader) are asserted as
 * honest absence, never as zero and never as a throw.
 */
import { describe, expect, it } from "vitest";
import {
  deriveAverageCpuPercent,
  formatVerificationScopeUsageSuffix,
  readVerificationScopeUsage,
  type VerificationScopeUsageReaderDeps,
} from "../verification-scope-usage.js";

const SCOPE_PATH = "/user.slice/user-1000.slice/user@1000.service/app.slice/run-rufu-968.scope";

function makeFakeFs(files: Record<string, string>) {
  const reads: string[] = [];
  const deps: VerificationScopeUsageReaderDeps = {
    procRoot: "/fake-proc",
    cgroupRoot: "/fake-cgroup",
    readFile: (filePath: string) => {
      reads.push(filePath);
      return Object.prototype.hasOwnProperty.call(files, filePath) ? files[filePath] : undefined;
    },
  };
  return { deps, reads };
}

function scopeFiles(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    "/fake-proc/777/cgroup": `0::${SCOPE_PATH}\n`,
    [`/fake-cgroup${SCOPE_PATH}/cpu.stat`]: "usage_usec 6000000\nsystem_usec 100000\n",
    [`/fake-cgroup${SCOPE_PATH}/memory.peak`]: "432013312\n",
    ...overrides,
  };
}

describe("readVerificationScopeUsage", () => {
  it("reads both numbers from a healthy cgroup-v2 transient scope", () => {
    const { deps } = makeFakeFs(scopeFiles());
    const sample = readVerificationScopeUsage(777, deps);
    expect(sample).toEqual({ cpuUsageUsec: 6_000_000, peakMemoryBytes: 432_013_312 });
    expect(formatVerificationScopeUsageSuffix({ ...sample, durationMs: 10_000 })).toBe(
      "measured: cpu=6.0s avg=60% peak=412MiB",
    );
  });

  it("degrades to cpu-only when both memory files are absent (never a fabricated peak)", () => {
    const files = scopeFiles();
    delete files[`/fake-cgroup${SCOPE_PATH}/memory.peak`];
    delete files[`/fake-cgroup${SCOPE_PATH}/memory.current`];
    const cpuOnly = readVerificationScopeUsage(777, makeFakeFs(files).deps);
    expect(cpuOnly).toEqual({ cpuUsageUsec: 6_000_000 });
    expect(formatVerificationScopeUsageSuffix({ ...cpuOnly, durationMs: 10_000 })).toBe(
      "measured: cpu=6.0s avg=60%",
    );
  });

  it("falls back to memory.current only when memory.peak is absent", () => {
    const files = scopeFiles({
      [`/fake-cgroup${SCOPE_PATH}/memory.current`]: "104857600\n",
    });
    delete files[`/fake-cgroup${SCOPE_PATH}/memory.peak`];
    const sample = readVerificationScopeUsage(777, makeFakeFs(files).deps);
    expect(sample).toEqual({ cpuUsageUsec: 6_000_000, peakMemoryBytes: 104_857_600 });
  });

  it("prefers memory.peak over memory.current when both exist", () => {
    const files = scopeFiles({
      [`/fake-cgroup${SCOPE_PATH}/memory.current`]: "104857600\n",
    });
    const sample = readVerificationScopeUsage(777, makeFakeFs(files).deps);
    expect(sample?.peakMemoryBytes).toBe(432_013_312);
  });

  it("returns undefined when the scope files carry nothing usable", () => {
    const files = scopeFiles();
    delete files[`/fake-cgroup${SCOPE_PATH}/cpu.stat`];
    delete files[`/fake-cgroup${SCOPE_PATH}/memory.peak`];
    delete files[`/fake-cgroup${SCOPE_PATH}/memory.current`];
    expect(readVerificationScopeUsage(777, makeFakeFs(files).deps)).toBeUndefined();
  });

  it("returns undefined when the cgroup file itself is missing", () => {
    const { deps } = makeFakeFs({});
    expect(readVerificationScopeUsage(777, deps)).toBeUndefined();
  });

  it("refuses the root path (a root cgroup's numbers are the whole machine's)", () => {
    const { deps } = makeFakeFs({
      "/fake-proc/777/cgroup": "0::/\n",
    });
    expect(readVerificationScopeUsage(777, deps)).toBeUndefined();
  });

  it("refuses a non-.scope leaf unit (a shared slice's usage is everyone's, not this run's)", () => {
    const { deps } = makeFakeFs({
      "/fake-proc/777/cgroup": "0::/user.slice/user-1000.slice/user@1000.service\n",
      "/fake-cgroup/user.slice/user-1000.slice/user@1000.service/cpu.stat": "usage_usec 999999999\n",
    });
    expect(readVerificationScopeUsage(777, deps)).toBeUndefined();
  });

  it("degrades a cgroup v1 body (no unified 0:: line) to absence", () => {
    const { deps } = makeFakeFs({
      "/fake-proc/777/cgroup": "12:pids:/user.slice\n4:cpu,cpuacct:/user.slice\n",
    });
    expect(readVerificationScopeUsage(777, deps)).toBeUndefined();
  });

  it("never throws when the injected readFile throws", () => {
    const deps: VerificationScopeUsageReaderDeps = {
      readFile: () => {
        throw new Error("boom");
      },
    };
    expect(() => readVerificationScopeUsage(777, deps)).not.toThrow();
    expect(readVerificationScopeUsage(777, deps)).toBeUndefined();
  });

  it("tolerates an unparseable cpu.stat without losing the memory dimension", () => {
    const { deps } = makeFakeFs(scopeFiles({
      [`/fake-cgroup${SCOPE_PATH}/cpu.stat`]: "garbage without a usage line\n",
    }));
    const sample = readVerificationScopeUsage(777, deps);
    expect(sample).toEqual({ peakMemoryBytes: 432_013_312 });
    expect(formatVerificationScopeUsageSuffix(sample)).toBe("measured: peak=412MiB");
  });

  it("refuses an unusable pid", () => {
    const { deps } = makeFakeFs(scopeFiles());
    expect(readVerificationScopeUsage(undefined, deps)).toBeUndefined();
    expect(readVerificationScopeUsage(0, deps)).toBeUndefined();
    expect(readVerificationScopeUsage(-1, deps)).toBeUndefined();
    expect(readVerificationScopeUsage(1.5, deps)).toBeUndefined();
  });
});

describe("deriveAverageCpuPercent", () => {
  it("computes the worked fixture: usage_usec=6000000 over durationMs=10000 equals 60", () => {
    expect(deriveAverageCpuPercent(6_000_000, 10_000)).toBe(60);
  });

  it("returns undefined when either input is missing or non-positive", () => {
    expect(deriveAverageCpuPercent(undefined, 10_000)).toBeUndefined();
    expect(deriveAverageCpuPercent(6_000_000, undefined)).toBeUndefined();
    expect(deriveAverageCpuPercent(6_000_000, 0)).toBeUndefined();
    expect(deriveAverageCpuPercent(6_000_000, -5)).toBeUndefined();
    expect(deriveAverageCpuPercent(Number.NaN, 10_000)).toBeUndefined();
  });
});

describe("formatVerificationScopeUsageSuffix", () => {
  it("renders only the fields the sample actually has", () => {
    expect(formatVerificationScopeUsageSuffix({ cpuUsageUsec: 12_400_000 })).toBe("measured: cpu=12.4s");
    expect(formatVerificationScopeUsageSuffix({ peakMemoryBytes: 412 * 1024 * 1024 })).toBe("measured: peak=412MiB");
    expect(
      formatVerificationScopeUsageSuffix({ cpuUsageUsec: 12_400_000, durationMs: 21_379, peakMemoryBytes: 412 * 1024 * 1024 }),
    ).toBe("measured: cpu=12.4s avg=58% peak=412MiB");
  });

  it("returns undefined for an empty or absent sample (absent never renders as zero)", () => {
    expect(formatVerificationScopeUsageSuffix(undefined)).toBeUndefined();
    expect(formatVerificationScopeUsageSuffix({})).toBeUndefined();
  });
});