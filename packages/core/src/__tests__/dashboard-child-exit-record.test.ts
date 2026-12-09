import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DASHBOARD_CHILD_EXIT_MUTATION_TYPE,
  DASHBOARD_CHILD_EXIT_RECORD_SCHEMA,
  buildDashboardChildExitRecord,
  childSelfSamplePath,
  drainPendingDashboardChildExits,
  listPendingChildExitRecordPaths,
  normalizeDashboardChildExitRecord,
  parseOomKillCount,
  parseSwapFreeBytes,
  pendingChildExitRecordsDir,
  readChildSelfSampleFile,
  readPendingChildExitRecordFile,
  removePendingChildExitRecordFile,
  resolveChildHeapSample,
  writeChildSelfSample,
  writePendingChildExitRecord,
  type DashboardChildExitRecord,
  type DashboardChildSelfSample,
} from "../process/dashboard-child-exit-record.js";
import { readHostMemoryProbe } from "../process/host-memory-probe.js";
import type { RunAuditSinkHost } from "../run-audit/emit-bounded-run-audit.js";

/*
FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460):
Behavioral coverage for the durable child-exit record contract: validation stays closed (unknown values
are null, never coerced), the pid-match provenance rule is one pure decision, the pending-file handoff
sorts chronologically and survives same-millisecond writes, and the drain is at-most-once per landed row
with a hostile-sink-proof emit and one mailbox notice per episode.
*/

function tmpFusionDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "rufu-460-core-"));
}

function baseRecord(overrides: Partial<DashboardChildExitRecord> = {}): DashboardChildExitRecord {
  return {
    schema: DASHBOARD_CHILD_EXIT_RECORD_SCHEMA,
    recordedAt: "2026-12-08T12:00:00.000Z",
    pid: 4242,
    exitCode: 1,
    signal: null,
    uptimeMs: 12_345,
    restartCount: 2,
    wasStopping: false,
    cause: "crash",
    episodeId: "crash-1733668800000-4242",
    childSample: null,
    sampleRejection: "no-sample",
    host: { memAvailableBytes: 1_000_000, swapFreeBytes: 2_000_000, oomKills: 3 },
    ...overrides,
  };
}

/** A host that records every row it is handed and answers `recorded`. */
function recordingHost(rows: Array<Record<string, unknown>>): RunAuditSinkHost {
  return {
    recordRunAuditEvent: async (event: Record<string, unknown>) => {
      rows.push(event);
    },
  } as unknown as RunAuditSinkHost;
}

describe("normalizeDashboardChildExitRecord", () => {
  it("passes a valid record through unchanged", () => {
    const record = baseRecord();
    expect(normalizeDashboardChildExitRecord(record)).toEqual(record);
  });

  it("refuses a wrong schema, unknown cause, and non-object payloads as malformed (null)", () => {
    expect(normalizeDashboardChildExitRecord(null)).toBeNull();
    expect(normalizeDashboardChildExitRecord("nope")).toBeNull();
    expect(normalizeDashboardChildExitRecord({ ...baseRecord(), schema: 99 })).toBeNull();
    expect(normalizeDashboardChildExitRecord({ ...baseRecord(), cause: "exploded" })).toBeNull();
    expect(normalizeDashboardChildExitRecord({ ...baseRecord(), recordedAt: "" })).toBeNull();
  });

  it("keeps unknown values null instead of coercing them to 0 or -1", () => {
    const normalized = normalizeDashboardChildExitRecord({
      ...baseRecord(),
      pid: "not-a-pid",
      exitCode: NaN,
      signal: 7,
      uptimeMs: -5,
      restartCount: undefined,
      host: { memAvailableBytes: "lots", swapFreeBytes: null, oomKills: undefined },
    });
    expect(normalized).not.toBeNull();
    expect(normalized!.pid).toBeNull();
    expect(normalized!.exitCode).toBeNull();
    expect(normalized!.signal).toBeNull();
    expect(normalized!.uptimeMs).toBeNull();
    expect(normalized!.restartCount).toBe(0);
    expect(normalized!.host.memAvailableBytes).toBeNull();
    expect(normalized!.host.swapFreeBytes).toBeNull();
    expect(normalized!.host.oomKills).toBeNull();
  });

  it("enforces the provenance invariant on read: a sample paired with a rejection keeps only the null sample", () => {
    const normalized = normalizeDashboardChildExitRecord({
      ...baseRecord(),
      childSample: { pid: 4242, heapUsedBytes: 10, heapLimitBytes: 20, rssBytes: 30, source: "child-self-report", ageMs: 5 },
      sampleRejection: "pid-mismatch",
    });
    expect(normalized!.childSample).toBeNull();
    expect(normalized!.sampleRejection).toBe("pid-mismatch");
  });
});

describe("resolveChildHeapSample (the pid-match provenance rule)", () => {
  const sample = { pid: 4242, heapUsedBytes: 100, heapLimitBytes: 200, rssBytes: 300, source: "child-self-report", atMs: 900 };

  it("attributes a sample whose pid equals the dead child's pid, with the measured age", () => {
    const resolved = resolveChildHeapSample(4242, sample, true, null, 1000);
    expect(resolved.rejection).toBeNull();
    expect(resolved.sample).toEqual({
      pid: 4242,
      heapUsedBytes: 100,
      heapLimitBytes: 200,
      rssBytes: 300,
      source: "child-self-report",
      ageMs: 100,
    });
  });

  it("rejects a stale sample from another generation as pid-mismatch", () => {
    const resolved = resolveChildHeapSample(9999, sample, true, null, 1000);
    expect(resolved.sample).toBeNull();
    expect(resolved.rejection).toBe("pid-mismatch");
  });

  it("answers the fixed rejection codes for every unattributable shape", () => {
    expect(resolveChildHeapSample(null, sample, true, null, 1000).rejection).toBe("no-pid");
    expect(resolveChildHeapSample(4242, null, false, null, 1000).rejection).toBe("no-sample");
    expect(resolveChildHeapSample(4242, null, true, "unreadable", 1000).rejection).toBe("unreadable");
    expect(resolveChildHeapSample(4242, { source: "guessed-by-parent" }, true, null, 1000).rejection).toBe("malformed");
    expect(resolveChildHeapSample(4242, { ...sample, pid: "4242" }, true, null, 1000).rejection).toBe("malformed");
  });

  it("never produces a negative age when the sample timestamp is ahead of the death clock", () => {
    const resolved = resolveChildHeapSample(4242, { ...sample, atMs: 2000 }, true, null, 1000);
    expect(resolved.sample!.ageMs).toBe(0);
  });
});

describe("pending record handoff files", () => {
  let fusionDir: string;
  beforeEach(() => { fusionDir = tmpFusionDir(); });
  afterEach(() => { fs.rmSync(fusionDir, { recursive: true, force: true }); });

  it("writes, lists chronologically, reads, and deletes one record", () => {
    const written = writePendingChildExitRecord(fusionDir, baseRecord(), { nowMs: 1_733_668_800_000 });
    expect(written).not.toBeNull();
    const paths = listPendingChildExitRecordPaths(fusionDir);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toBe(written);
    const read = readPendingChildExitRecordFile(written!);
    expect(read.record).toEqual(baseRecord());
    expect(removePendingChildExitRecordFile(written!)).toBe(true);
    expect(listPendingChildExitRecordPaths(fusionDir)).toHaveLength(0);
  });

  it("does not let two deaths in the same millisecond collide", () => {
    writePendingChildExitRecord(fusionDir, baseRecord({ pid: 1 }), { nowMs: 1_733_668_800_000 });
    writePendingChildExitRecord(fusionDir, baseRecord({ pid: 2 }), { nowMs: 1_733_668_800_000 });
    const paths = listPendingChildExitRecordPaths(fusionDir);
    expect(paths).toHaveLength(2);
  });

  it("lists an absent pending directory as empty instead of throwing", () => {
    expect(listPendingChildExitRecordPaths(path.join(fusionDir, "never-created"))).toEqual([]);
  });
});

describe("child self-sample file", () => {
  let fusionDir: string;
  beforeEach(() => { fusionDir = tmpFusionDir(); });
  afterEach(() => { fs.rmSync(fusionDir, { recursive: true, force: true }); });

  it("reads back what the child wrote, with no read failure", () => {
    const sample: DashboardChildSelfSample = { pid: 7, heapUsedBytes: 1, heapLimitBytes: 2, rssBytes: 3, source: "child-self-report", atMs: 4 };
    expect(writeChildSelfSample(fusionDir, sample)).toBe(true);
    const read = readChildSelfSampleFile(fusionDir);
    expect(read.hasFile).toBe(true);
    expect(read.readFailure).toBeNull();
    expect(read.raw).toEqual(sample);
  });

  it("distinguishes a never-written sample (no-sample) from an unreadable one (unreadable)", () => {
    const never = readChildSelfSampleFile(fusionDir);
    expect(never.hasFile).toBe(false);
    expect(never.readFailure).toBeNull();

    fs.mkdirSync(path.dirname(childSelfSamplePath(fusionDir)), { recursive: true });
    fs.writeFileSync(childSelfSamplePath(fusionDir), "{ not json", "utf8");
    const broken = readChildSelfSampleFile(fusionDir);
    expect(broken.hasFile).toBe(true);
    expect(broken.readFailure).toBe("unreadable");
  });
});

describe("host memory probe", () => {
  it("parses SwapFree and oom_kill from /proc-shaped contents", () => {
    expect(parseSwapFreeBytes("MemTotal:       16384000 kB\nSwapFree:        8192 kB\n")).toBe(8192 * 1024);
    expect(parseSwapFreeBytes("MemTotal: 1 kB\n")).toBeNull();
    expect(parseOomKillCount("pgfault 100\noom_kill 7\noom_kill_extra 9\n")).toBe(7);
    expect(parseOomKillCount("pgfault 100\n")).toBeNull();
  });

  it("answers null for the /proc-derived fields off Linux and on read failure, never throws", () => {
    const darwin = readHostMemoryProbe({ platform: "darwin" });
    expect(darwin.swapFreeBytes).toBeNull();
    expect(darwin.oomKills).toBeNull();

    const linuxBroken = readHostMemoryProbe({
      platform: "linux",
      readFile: () => { throw new Error("EACCES"); },
    });
    expect(linuxBroken.swapFreeBytes).toBeNull();
    expect(linuxBroken.oomKills).toBeNull();

    const linuxOk = readHostMemoryProbe({
      platform: "linux",
      readFile: (p) => (p === "/proc/meminfo" ? "SwapFree: 4096 kB\n" : "oom_kill 2\n"),
    });
    expect(linuxOk.swapFreeBytes).toBe(4096 * 1024);
    expect(linuxOk.oomKills).toBe(2);
    expect(linuxOk.memAvailableBytes).toBeTypeOf("number");
  });
});

describe("drainPendingDashboardChildExits", () => {
  let fusionDir: string;
  beforeEach(() => { fusionDir = tmpFusionDir(); });
  afterEach(() => { fs.rmSync(fusionDir, { recursive: true, force: true }); });

  function seedPending(records: DashboardChildExitRecord[], stamp: number): void {
    records.forEach((record, index) => {
      writePendingChildExitRecord(fusionDir, record, { nowMs: stamp + index });
    });
  }

  it("emits exactly one audit row per record and deletes each file after the row lands", async () => {
    const rows: Array<Record<string, unknown>> = [];
    seedPending([baseRecord({ pid: 1 }), baseRecord({ pid: 2, cause: "crash-loop-give-up" })], 1_733_668_800_000);
    const result = await drainPendingDashboardChildExits({ fusionDir, auditHost: recordingHost(rows) });
    expect(result.drained).toBe(2);
    expect(result.emitted).toBe(2);
    expect(result.emitFailed).toBe(0);
    expect(result.malformed).toBe(0);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      agentId: "dashboard-supervisor",
      domain: "database",
      mutationType: DASHBOARD_CHILD_EXIT_MUTATION_TYPE,
      target: "dashboard-child:1",
    });
    expect((rows[0].metadata as Record<string, unknown>).cause).toBe("crash");
    // Both files landed: the pending directory is empty.
    expect(listPendingChildExitRecordPaths(fusionDir)).toHaveLength(0);
    expect(result.records).toHaveLength(2);
  });

  it("keeps the file when the host write fails so the next boot retries (at-most-once per landed row)", async () => {
    const failingHost = {
      recordRunAuditEvent: async () => { throw new Error("sink down"); },
    } as unknown as RunAuditSinkHost;
    seedPending([baseRecord()], 1_733_668_800_000);
    const result = await drainPendingDashboardChildExits({ fusionDir, auditHost: failingHost });
    expect(result.emitFailed).toBe(1);
    expect(result.emitted).toBe(0);
    expect(listPendingChildExitRecordPaths(fusionDir)).toHaveLength(1);
  });

  it("deletes on an absent host (absent = can never land) without emitting", async () => {
    seedPending([baseRecord()], 1_733_668_800_000);
    const result = await drainPendingDashboardChildExits({ fusionDir, auditHost: null as unknown as RunAuditSinkHost });
    expect(result.emitted).toBe(0);
    expect(result.drained).toBe(1);
    expect(listPendingChildExitRecordPaths(fusionDir)).toHaveLength(0);
  });

  it("deletes and counts a malformed file without emitting a row for it", async () => {
    const rows: Array<Record<string, unknown>> = [];
    fs.mkdirSync(pendingChildExitRecordsDir(fusionDir), { recursive: true });
    fs.writeFileSync(path.join(pendingChildExitRecordsDir(fusionDir), "1733668800000-0000-1.json"), "{ broken", "utf8");
    const result = await drainPendingDashboardChildExits({ fusionDir, auditHost: recordingHost(rows) });
    expect(result.malformed).toBe(1);
    expect(result.drained).toBe(0);
    expect(rows).toHaveLength(0);
    expect(listPendingChildExitRecordPaths(fusionDir)).toHaveLength(0);
  });

  it("raises one mailbox notice per episode, deduped on the episode key, and names what was not measured", async () => {
    const notices: Array<{ input: Record<string, unknown>; key: string }> = [];
    const episodeId = "crash-1733668800000-4242";
    seedPending([
      baseRecord({ episodeId, childSample: null, sampleRejection: "pid-mismatch" }),
      baseRecord({ episodeId, cause: "crash-loop-give-up", restartCount: 4 }),
    ], 1_733_668_800_000);
    const result = await drainPendingDashboardChildExits({
      fusionDir,
      auditHost: recordingHost([]),
      resolveMailbox: () => ({
        sendMessageOnce: async (input: Record<string, unknown>, key: string) => {
          notices.push({ input, key });
          return { inserted: true };
        },
      }),
    });
    // Both records carry the SAME episode: the one-shot seam dedupes on the key, and the drain calls
    // once per record with the same key — the store-side idempotency is what makes it one notice.
    expect(notices).toHaveLength(2);
    expect(notices[0].key).toBe(notices[1].key);
    expect(notices[0].key).toBe(`${DASHBOARD_CHILD_EXIT_MUTATION_TYPE}:episode:${episodeId}`);
    // The prose names what was NOT measured.
    expect(String(notices[0].input.content)).toContain("child heap sample NOT measured (pid-mismatch)");
    expect(String(notices[0].input.content)).toContain("Episode crash-1733668800000-4242");
    // Mailbox metadata stays ids/enums/booleans; the prose lives in `content` only.
    const metadata = notices[0].input.metadata as Record<string, unknown>;
    expect(metadata.kind).toBe("dashboard-child-exit-notice");
    expect(metadata.childSampleMeasured).toBe(false);
    expect(result.notices).toBe(2);
  });

  /*
  FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
  A planned recycle is not a crash: the audit row still attributes cause "recycle" (a deliberate
  replacement must never be filed as a death), but no mailbox notice is raised - the notice is the
  "the dashboard crashed" alarm, and an operator-opted recycle is not an alarm.
  */
  it("records a planned recycle as cause recycle without raising a crash notice", async () => {
    const rows: Array<Record<string, unknown>> = [];
    const notices: Array<{ input: Record<string, unknown>; key: string }> = [];
    seedPending([baseRecord({ cause: "recycle", exitCode: 88, episodeId: "recycle-1733668800000-4242" })], 1_733_668_800_000);
    const result = await drainPendingDashboardChildExits({
      fusionDir,
      auditHost: recordingHost(rows),
      resolveMailbox: () => ({
        sendMessageOnce: async (input: Record<string, unknown>, key: string) => {
          notices.push({ input, key });
          return { inserted: true };
        },
      }),
    });
    expect(result.emitted).toBe(1);
    expect((rows[0].metadata as Record<string, unknown>).cause).toBe("recycle");
    expect(notices).toHaveLength(0);
    expect(result.notices).toBe(0);
    // The row landed: the pending file is deleted like any other drained record.
    expect(listPendingChildExitRecordPaths(fusionDir)).toHaveLength(0);
  });

  it("survives a hostile sink: a rejecting mailbox and a hanging host cannot fail the drain", async () => {
    seedPending([baseRecord()], 1_733_668_800_000);
    const hangingHost = {
      recordRunAuditEvent: () => new Promise(() => undefined), // never settles
    } as unknown as RunAuditSinkHost;
    const result = await drainPendingDashboardChildExits({
      fusionDir,
      auditHost: hangingHost,
      resolveMailbox: () => ({
        sendMessageOnce: async () => { throw new Error("mailbox down"); },
      }),
    });
    // The bounded seam time-bounds the hanging host; the drain completes with the record counted.
    expect(result.drained).toBe(1);
    expect(result.records).toHaveLength(1);
  });

  it("builds a record from the assembly, host probe, and resolved sample", () => {
    const record = buildDashboardChildExitRecord(
      { pid: 5, exitCode: null, signal: "SIGKILL", uptimeMs: 900, restartCount: 1, wasStopping: true, cause: "crash", episodeId: "ep-1" },
      { memAvailableBytes: 10, swapFreeBytes: null, oomKills: 0 },
      { sample: null, rejection: "no-pid" },
      1_733_668_800_000,
    );
    expect(record).toMatchObject({
      pid: 5,
      exitCode: null,
      signal: "SIGKILL",
      wasStopping: true,
      cause: "crash",
      episodeId: "ep-1",
      childSample: null,
      sampleRejection: "no-pid",
      host: { memAvailableBytes: 10, swapFreeBytes: null, oomKills: 0 },
    });
    expect(record.recordedAt).toBe(new Date(1_733_668_800_000).toISOString());
  });
});