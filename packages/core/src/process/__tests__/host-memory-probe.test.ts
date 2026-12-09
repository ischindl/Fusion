import { describe, it, expect } from "vitest";
import {
  readHostMemoryProbe,
  parseSwapFreeBytes,
  parseOomKillCount,
} from "../host-memory-probe.js";

/*
FNXC:HostMemoryProbe 2026-12-08-20:44 (RUFU-460):
The host-truth contract the crash record and the /metrics host gauges both consume. The two rules
this file pins are the ones the spec states as invariants:

1. Off Linux every /proc-derived field is null/unknown and NOTHING throws - the probe must degrade
   to honest absence on a macOS or Windows target, because the record machinery runs everywhere the
   dashboard runs.
2. oom_kill is a CUMULATIVE COUNTER with no attribution field. Attributing a specific kill needs a
   privileged dmesg read this product does not automate, so the reading's shape is the proof: it
   carries exactly the three documented members and nothing that could name a victim process.

And the honesty rule underneath both: an unknown is null, never 0 and never -1. A 0 from a failed
read would be indistinguishable from a host that genuinely has zero swap free or has never been
OOM-killed.
*/

describe("host memory probe parsers", () => {
  it("parses SwapFree from /proc/meminfo-shaped contents", () => {
    expect(parseSwapFreeBytes("MemTotal:       16384000 kB\nSwapFree:        8192 kB\n")).toBe(8192 * 1024);
    expect(parseSwapFreeBytes("SwapFree: 0 kB\n")).toBe(0); // a genuine zero measurement stays 0
    expect(parseSwapFreeBytes("MemTotal: 1 kB\n")).toBeNull(); // absent key is unknown, never 0
    expect(parseSwapFreeBytes("SwapFree:       -5 kB\n")).toBeNull(); // a negative value is malformed
  });

  it("parses the oom_kill line of /proc/vmstat without matching lookalike keys", () => {
    expect(parseOomKillCount("pgfault 100\noom_kill 7\noom_kill_extra 9\n")).toBe(7);
    expect(parseOomKillCount("oom_kill 0\n")).toBe(0); // a genuine zero counter stays 0
    expect(parseOomKillCount("pgfault 100\n")).toBeNull(); // absent counter is unknown, never 0
  });
});

describe("readHostMemoryProbe host-truth contract", () => {
  it("answers null for every /proc-derived field off Linux and never throws", () => {
    for (const platform of ["darwin", "win32", "freebsd"]) {
      const reading = readHostMemoryProbe({
        platform,
        readFile: () => { throw new Error("must never be read off Linux"); },
      });
      expect(reading.swapFreeBytes).toBeNull();
      expect(reading.oomKills).toBeNull();
      // The available-memory reading is not /proc-derived; it degrades through its own seam and is
      // finite or null - never a fabricated number.
      expect(reading.memAvailableBytes === null || Number.isFinite(reading.memAvailableBytes)).toBe(true);
    }
  });

  it("answers null for the /proc-derived fields when a Linux read fails", () => {
    const broken = readHostMemoryProbe({
      platform: "linux",
      readFile: () => { throw new Error("EACCES"); },
    });
    expect(broken.swapFreeBytes).toBeNull();
    expect(broken.oomKills).toBeNull();
  });

  it("returns the measured readings when the Linux files are readable", () => {
    const ok = readHostMemoryProbe({
      platform: "linux",
      readFile: (p) => (p === "/proc/meminfo" ? "SwapFree: 4096 kB\n" : "oom_kill 2\n"),
    });
    expect(ok.swapFreeBytes).toBe(4096 * 1024);
    expect(ok.oomKills).toBe(2);
  });

  it("never throws on garbage contents: every failure mode lands in a null field", () => {
    const garbage = readHostMemoryProbe({
      platform: "linux",
      readFile: () => "\u0000\u0001not proc contents at all",
    });
    expect(garbage.swapFreeBytes).toBeNull();
    expect(garbage.oomKills).toBeNull();
  });

  it("reports oom_kill as a bare counter: the reading carries no attribution field", () => {
    const reading = readHostMemoryProbe({
      platform: "linux",
      readFile: (p) => (p === "/proc/meminfo" ? "SwapFree: 0 kB\n" : "oom_kill 22\n"),
    });
    // The shape IS the proof: exactly the three documented members, so no surface can launder a
    // counter into "this process was killed by oom" without adding a field this test would refuse.
    expect(Object.keys(reading).sort()).toEqual(["memAvailableBytes", "oomKills", "swapFreeBytes"]);
    expect(reading.oomKills).toBe(22);
    // SwapFree 0 kB is a genuine measurement of an exhausted valve, not an unknown.
    expect(reading.swapFreeBytes).toBe(0);
  });

  it("keeps unknowns null, never 0 or -1, across every failure shape", () => {
    const noSwapKey = readHostMemoryProbe({ platform: "linux", readFile: () => "MemTotal: 1 kB\n" });
    expect(noSwapKey.swapFreeBytes).toBeNull();
    expect(noSwapKey.oomKills).toBeNull();
    for (const value of [noSwapKey.swapFreeBytes, noSwapKey.oomKills, noSwapKey.memAvailableBytes]) {
      expect(value).not.toBe(-1);
      // null is the only allowed "unknown"; a numeric 0 here would have to be a real measurement.
    }
  });
});