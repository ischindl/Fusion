/**
 * RUFU-453 — the bounded drain writer is a pure function of its injected write, so every bound is
 * provable with a fake sink and no database: coalescing, the write bound, one-retry-then-spill,
 * overflow accounting, shutdown drain, and hostile-write containment.
 *
 * Bounds come from the writer's own env overrides so the case runs in single-digit milliseconds
 * instead of waiting on the production 25 ms window / 2000 ms bound (no-slow-tests rule).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  RUN_AUDIT_SINK_BATCH_MAX,
  createRunAuditSinkWriter,
  type RunAuditSinkDeadLetter,
  type RunAuditSinkRow,
} from "../run-audit/audit-sink-writer.js";
import {
  RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY,
  RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY,
  RUN_AUDIT_RUN_ID_MAX_CHARS,
} from "../run-audit/run-id-cap.js";

function row(mutationType = "task:updated", target = "FN-1") {
  return {
    agentId: "executor",
    runId: "run-1",
    domain: "database" as const,
    mutationType,
    target,
    metadata: { taskId: "FN-1" },
  };
}

function fakeDeadLetter(opts: { hangAppend?: boolean } = {}) {
  const appended: { row: RunAuditSinkRow; reason: string }[] = [];
  const sink: RunAuditSinkDeadLetter = {
    async append(rowArg, reason) {
      appended.push({ row: rowArg, reason });
      if (opts.hangAppend) await new Promise<never>(() => {});
      return { written: true, suppressed: false };
    },
    stats: () => ({ path: "/tmp/dead-letter.jsonl", bytes: 0, rows: appended.length }),
  };
  return { sink, appended };
}

/** A write the test controls: settles on command, reports every invocation and its concurrency. */
function controllableWrite(opts: { latencyMs?: number; fail?: boolean | (() => boolean); hang?: boolean } = {}) {
  const calls: RunAuditSinkRow[][] = [];
  let inFlight = 0;
  let peakConcurrency = 0;
  const write = async (rows: RunAuditSinkRow[]) => {
    calls.push(rows);
    inFlight += 1;
    peakConcurrency = Math.max(peakConcurrency, inFlight);
    try {
      // A hang with no timer at all: nothing here can then keep the vitest worker alive past the case.
      if (opts.hang) await new Promise<never>(() => {});
      if (opts.latencyMs) await new Promise((resolve) => setTimeout(resolve, opts.latencyMs));
      const shouldFail = typeof opts.fail === "function" ? opts.fail() : opts.fail === true;
      if (shouldFail) throw new Error("sink refused the batch");
    } finally {
      inFlight -= 1;
    }
  };
  return { write, calls, peak: () => peakConcurrency };
}

const FAST_ENV = {
  FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "1",
  FUSION_RUN_AUDIT_SINK_WRITE_BOUND_MS: "20",
};

afterEach(() => {
  vi.useRealTimers();
});

describe("createRunAuditSinkWriter", () => {
  it("coalesces 100 submits into ceil(100 / BATCH_MAX) writes instead of 100 transactions", async () => {
    const { write, calls, peak } = controllableWrite();
    const sink = createRunAuditSinkWriter({ write, env: { ...FAST_ENV, FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "50" } });

    for (let index = 0; index < 100; index += 1) sink.submit(row(`task:coalesced-${index}`));
    await sink.flush({ timeoutMs: 500 });

    expect(calls).toHaveLength(Math.ceil(100 / RUN_AUDIT_SINK_BATCH_MAX));
    expect(calls.every((batch) => batch.length <= RUN_AUDIT_SINK_BATCH_MAX)).toBe(true);
    expect(sink.stats().written).toBe(100);
    // A queue that never holds the window's rows is a queue with no backpressure signal.
    expect(sink.stats().coalesced).toBeGreaterThan(0);
    expect(sink.stats().queueDepth).toBe(0);
    expect(peak()).toBe(1);
  });

  it("runs one drain at a time even when submits keep arriving", async () => {
    const { write, calls, peak } = controllableWrite({ latencyMs: 5 });
    const sink = createRunAuditSinkWriter({ write, env: FAST_ENV });

    for (let index = 0; index < 17; index += 1) {
      sink.submit(row(`task:streaming-${index}`));
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await sink.flush({ timeoutMs: 500 });

    expect(calls.length).toBeGreaterThan(1);
    expect(peak()).toBe(1);
    expect(sink.stats().written).toBe(17);
  });

  it("counts a wedged write as timedOut and then as lateRecorded when it finally lands", async () => {
    const { write, calls } = controllableWrite({ latencyMs: 60 });
    const sink = createRunAuditSinkWriter({ write, env: FAST_ENV });

    sink.submit(row("task:wedged-a"));
    sink.submit(row("task:wedged-b"));
    await sink.flush({ timeoutMs: 500 });

    const stats = sink.stats();
    expect(stats.timedOut).toBe(1);
    // The row the pre-fix log line would have called lost was recorded. That gap is the whole defect.
    expect(stats.lateRecorded).toBe(2);
    expect(stats.written).toBe(2);
    expect(calls).toHaveLength(1);
  });

  it("retries a refused batch once and then spills it rather than hammering a struggling server", async () => {
    const { sink, appended } = fakeDeadLetter();
    const { write, calls } = controllableWrite({ fail: true });
    const writer = createRunAuditSinkWriter({ write, deadLetter: sink, env: FAST_ENV });

    writer.submit(row("task:refused-a"));
    writer.submit(row("task:refused-b"));
    writer.submit(row("task:refused-c"));
    await writer.flush({ timeoutMs: 500 });

    expect(calls).toHaveLength(2); // the attempt plus exactly one retry, never a backoff loop
    const stats = writer.stats();
    expect(stats.batchFailures).toBe(1);
    expect(stats.written).toBe(0);
    expect(stats.spilledToDeadLetter).toBe(3);
    expect(appended).toHaveLength(3);
    expect(appended[0]!.row.mutationType).toBe("task:refused-a");
    expect(appended[0]!.reason).toContain("batch-refused");
  });

  it("spills the newest row at the queue ceiling and never grows past it", async () => {
    const { sink, appended } = fakeDeadLetter();
    const { write, calls } = controllableWrite({ hang: true });
    const writer = createRunAuditSinkWriter({
      write,
      deadLetter: sink,
      // A window wide enough that nothing drains while the burst is measured.
      env: { ...FAST_ENV, FUSION_RUN_AUDIT_SINK_QUEUE_MAX: "3", FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000" },
    });

    const results = Array.from({ length: 6 }, (_, index) => writer.submit(row(`task:burst-${index}`)));
    const depthDuringBurst = writer.stats();
    // Spilling is asynchronous; a turn of the loop settles the fake sink without draining the queue.
    await new Promise((resolve) => setImmediate(resolve));

    expect(results.slice(0, 3).every((result) => result.queued && !result.spilled)).toBe(true);
    expect(results.slice(3).every((result) => result.accepted && !result.queued && result.spilled)).toBe(true);
    expect(depthDuringBurst.queueDepth).toBe(3);
    expect(depthDuringBurst.queuePeak).toBe(3);
    expect(appended).toHaveLength(3);
    expect(appended[0]!.row.mutationType).toBe("task:burst-3");
    expect(calls).toHaveLength(0);
    // Clearing the armed window keeps a live timer from outliving the case.
    await writer.stop({ timeoutMs: 1 });
  });

  /*
  FNXC:RunAuditSink 2026-11-23-14:20 (RUFU-1093):
  The RUFU-1093 characterization: a one-shot `fn task comment`/`fn task steer` process emits its
  `task:comment-delivery` row, prints its result, and exits inside the 25 ms coalescing window, so the
  writer's shutdown (`stop()`) is the only thing standing between that accepted row and the database.
  Before the fix `stop()` cleared the flush timer and handed the still-queued row straight to the spill
  path with reason `shutdown-drain`, never asking the healthy database for it. That is the row the
  operator saw counted as `spilled=0` (the summary line is printed mid-flight inside `submit()`), then
  lost. This case pins the first permitted disposition: a shutdown that holds rows against a write that
  would succeed must WRITE them, not spill them.
  */
  it("writes still-queued rows at shutdown when the write succeeds, rather than spilling them unread", async () => {
    const { sink, appended } = fakeDeadLetter();
    const { write, calls } = controllableWrite();
    // A window wide enough that the coalescing flush can never fire before the shutdown reaches the queue.
    const writer = createRunAuditSinkWriter({
      write,
      deadLetter: sink,
      env: { ...FAST_ENV, FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000" },
    });

    writer.submit(row("task:exit-drain"));
    await writer.stop({ timeoutMs: 200 });

    expect(calls).toHaveLength(1);
    const stats = writer.stats();
    expect(stats.written).toBe(1);
    expect(stats.spilledToDeadLetter).toBe(0);
    expect(stats.deadLetterSuppressed).toBe(0);
    expect(appended).toHaveLength(0);
  });

  it("keeps a non-zero write slice and spill for a tiny shutdown budget", async () => {
    const { sink, appended } = fakeDeadLetter();
    const { write, calls } = controllableWrite({ hang: true });
    const writer = createRunAuditSinkWriter({
      write,
      deadLetter: sink,
      env: { ...FAST_ENV, FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000" },
    });

    writer.submit(row("task:rufu1188-tiny-budget"));
    await writer.stop({ timeoutMs: 1 });

    expect(calls).toHaveLength(1);
    expect(appended).toHaveLength(1);
    expect(appended[0]!.reason).toBe("shutdown-drain");
    expect(writer.stats().spilledToDeadLetter).toBe(1);
  });

  it("spills what a shutdown drain could not write", async () => {
    const { sink, appended } = fakeDeadLetter();
    const { write } = controllableWrite({ hang: true });
    const writer = createRunAuditSinkWriter({
      write,
      deadLetter: sink,
      env: { ...FAST_ENV, FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000" },
    });

    for (let index = 0; index < 4; index += 1) writer.submit(row(`task:pending-${index}`));
    const startedAt = Date.now();
    await writer.stop({ timeoutMs: 30 });

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(writer.stats().spilledToDeadLetter).toBe(4);
    expect(appended.map((entry) => entry.reason)).toContain("shutdown-drain");
    // A stopped writer stops accepting, so the caller keeps its own bounded-write behavior.
    expect(writer.submit(row("task:after-stop")).accepted).toBe(false);
  });

  /*
  FNXC:RunAuditSink 2026-11-23-14:20 (RUFU-1093):
  The dispositions Step 2 must cover, each naming a state the pre-fix shutdown could not reach. Together
  with the success case above they hold the invariant: written + spilledToDeadLetter + deadLetterSuppressed
  explain every accepted row at exit, for a healthy write, a refused write, a hung write, a process with no
  dead-letter sink at all, and a batch already mid-write when the shutdown arrives. "submit after stop()
  returns accepted:false" is the unchanged terminal boundary the intake requires to stay exactly where it
  was, re-asserted here for the two arms that actually reach the write.
  */
  it("spills rows a shutdown write refused, names the reason, and still refuses submit after stop", async () => {
    const { sink, appended } = fakeDeadLetter();
    const write = vi.fn(async () => {
      throw new Error("deadlocked on a locked table");
    });
    const writer = createRunAuditSinkWriter({
      write,
      deadLetter: sink,
      env: { ...FAST_ENV, FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000" },
    });

    writer.submit(row("task:rufu1093-refused"));
    await writer.stop({ timeoutMs: 200 });

    expect(writer.stats().written).toBe(0);
    expect(writer.stats().spilledToDeadLetter).toBe(1);
    expect(appended[0]!.reason).toBe("shutdown-drain");
    expect(writer.submit(row("task:rufu1093-after")).accepted).toBe(false);
  });

  it("abandons a hung shutdown write at the bound, counts it timedOut once, and credits a late landing without double-writing", async () => {
    const { sink, appended } = fakeDeadLetter();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = vi.fn(async () => {
      await gate;
    });
    const writer = createRunAuditSinkWriter({
      write,
      deadLetter: sink,
      env: { ...FAST_ENV, FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000" },
    });

    writer.submit(row("task:rufu1093-hanglate"));
    const startedAt = Date.now();
    await writer.stop({ timeoutMs: 50 });
    expect(Date.now() - startedAt).toBeLessThan(500);

    expect(writer.stats().written).toBe(0);
    expect(writer.stats().timedOut).toBe(1);
    expect(writer.stats().spilledToDeadLetter).toBe(1);
    expect(writer.stats().lateRecorded).toBe(0);
    expect(writer.submit(row("task:rufu1093-after")).accepted).toBe(false);

    // The abandoned insert lands after the process already spilled the row. ON CONFLICT DO NOTHING makes
    // it a no-op, so it is credited lateRecorded, never counted written again.
    release();
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(writer.stats().lateRecorded).toBe(1);
    expect(writer.stats().written).toBe(0);
    expect(appended[0]!.reason).toBe("shutdown-drain");
  });

  it("writes at shutdown even with no dead-letter sink, so a healthy write needs no spill target", async () => {
    const write = vi.fn(async () => {});
    const writer = createRunAuditSinkWriter({
      write,
      env: { ...FAST_ENV, FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000" },
    });

    writer.submit(row("task:rufu1093-nosink-ok"));
    await writer.stop({ timeoutMs: 200 });

    expect(write).toHaveBeenCalledTimes(1);
    expect(writer.stats().written).toBe(1);
    expect(writer.stats().spilledToDeadLetter).toBe(0);
    expect(writer.stats().deadLetterSuppressed).toBe(0);
  });

  it("reports a shutdown loss as suppressed when there is no dead-letter sink to write it to", async () => {
    const write = vi.fn(async () => {
      throw new Error("no sink, no server");
    });
    const writer = createRunAuditSinkWriter({
      write,
      env: { ...FAST_ENV, FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000" },
    });

    writer.submit(row("task:rufu1093-nosink-refused"));
    await writer.stop({ timeoutMs: 200 });

    // The row is refused and there is nowhere to spill it. deadLetterSuppressed is the honest account of
    // that, and the only reason the exit line has to name a disposition at all.
    expect(writer.stats().written).toBe(0);
    expect(writer.stats().spilledToDeadLetter).toBe(0);
    expect(writer.stats().deadLetterSuppressed).toBe(1);
  });

  it("spills a batch already mid-write when the shutdown abandons it, without issuing a second insert", async () => {
    const { sink, appended } = fakeDeadLetter();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = vi.fn(async () => {
      await gate;
    });
    // batchMax=1 makes a single submit start a drain immediately, so the batch is spliced and mid-write by
    // the time the shutdown arrives, the in-flight hole the pre-fix stop() handed to nobody.
    const writer = createRunAuditSinkWriter({
      write,
      deadLetter: sink,
      env: {
        ...FAST_ENV,
        FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000",
        FUSION_RUN_AUDIT_SINK_BATCH_MAX: "1",
      },
    });

    writer.submit(row("task:rufu1093-inflight"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(write).toHaveBeenCalledTimes(1);

    const startedAt = Date.now();
    await writer.stop({ timeoutMs: 40 });
    expect(Date.now() - startedAt).toBeLessThan(500);

    expect(writer.stats().written).toBe(0);
    expect(writer.stats().spilledToDeadLetter).toBe(1);
    expect(appended[0]!.reason).toBe("shutdown-drain");

    // Releasing the abandoned write must NOT re-insert: still exactly one call. It lands, so it is
    // credited lateRecorded, never written again.
    release();
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(write).toHaveBeenCalledTimes(1);
    expect(writer.stats().lateRecorded).toBe(1);
    expect(writer.stats().written).toBe(0);
  });


  it("bounds a multi-batch shutdown write cycle by one deadline", async () => {
    const { sink, appended } = fakeDeadLetter();
    const { write, calls } = controllableWrite({ hang: true });
    const writer = createRunAuditSinkWriter({
      write,
      deadLetter: sink,
      env: {
        ...FAST_ENV,
        FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000",
        FUSION_RUN_AUDIT_SINK_BATCH_MAX: "2",
      },
    });

    for (let index = 0; index < 12; index += 1) writer.submit(row(`task:rufu1188-multi-${index}`));
    const startedAt = Date.now();
    await writer.stop({ timeoutMs: 60 });

    expect(calls).toHaveLength(1);
    const stats = writer.stats();
    expect(stats.written + stats.spilledToDeadLetter + stats.deadLetterSuppressed).toBe(12);
    expect(stats.queueDepth).toBe(0);
    expect(appended).toHaveLength(12);
    expect(appended.every((entry) => entry.reason === "shutdown-drain")).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(240);
  });

  it("does not grant a queued batch a fresh slice after seizing an in-flight drain", async () => {
    const { sink, appended } = fakeDeadLetter();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = vi.fn(async () => {
      await gate;
    });
    const writer = createRunAuditSinkWriter({
      write,
      deadLetter: sink,
      env: {
        ...FAST_ENV,
        FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000",
        FUSION_RUN_AUDIT_SINK_BATCH_MAX: "1",
        FUSION_RUN_AUDIT_SINK_WRITE_BOUND_MS: "1000",
      },
    });

    writer.submit(row("task:rufu1188-inflight"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(write).toHaveBeenCalledTimes(1);
    writer.submit(row("task:rufu1188-queued"));
    await writer.stop({ timeoutMs: 40 });
    const callsAtStop = write.mock.calls.length;
    const reasons = appended.map((entry) => entry.reason);

    release();
    for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setImmediate(resolve));

    expect(callsAtStop).toBe(1);
    expect(reasons).toEqual(["shutdown-drain", "shutdown-drain"]);
    expect(writer.stats().timedOut).toBe(1);
    expect(writer.stats().lateRecorded).toBe(1);
    expect(writer.stats().written).toBe(0);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("returns rows a ceiling-limited spill never handed", async () => {
    vi.useFakeTimers();
    const { sink, appended } = fakeDeadLetter({ hangAppend: true });
    const { write } = controllableWrite({ hang: true });
    const writer = createRunAuditSinkWriter({
      write,
      deadLetter: sink,
      env: {
        ...FAST_ENV,
        FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000",
        FUSION_RUN_AUDIT_SINK_BATCH_MAX: "2",
        FUSION_RUN_AUDIT_SINK_WRITE_BOUND_MS: "1000",
      },
      now: () => Date.now(),
    });

    for (let index = 0; index < 4; index += 1) writer.submit(row(`task:rufu1188-spill-${index}`));
    let stopped = false;
    const stopping = writer.stop({ timeoutMs: 40 });
    void stopping.then(
      () => { stopped = true; },
      () => { stopped = true; },
    );
    await vi.advanceTimersByTimeAsync(40);
    await Promise.resolve();

    expect(stopped).toBe(true);
    const stats = writer.stats();
    expect(stats.deadLetterSuppressed).toBe(1);
    expect(stats.spilledToDeadLetter).toBe(0);
    expect(stats.queueDepth).toBe(3);
    expect(appended).toHaveLength(1);
  });

  it("returns immediately from flush after stop while rows remain", async () => {
    const { sink } = fakeDeadLetter();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = vi.fn(async () => {
      await gate;
    });
    const writer = createRunAuditSinkWriter({
      write,
      deadLetter: sink,
      env: {
        ...FAST_ENV,
        FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000",
        FUSION_RUN_AUDIT_SINK_BATCH_MAX: "1",
        FUSION_RUN_AUDIT_SINK_WRITE_BOUND_MS: "1000",
      },
    });

    writer.submit(row("task:rufu1188-flush-inflight"));
    await new Promise((resolve) => setImmediate(resolve));
    writer.submit(row("task:rufu1188-flush-queued"));
    const stopping = writer.stop({ timeoutMs: 50 });
    expect(writer.stats().queueDepth).toBeGreaterThan(0);

    const outcome = await Promise.race([
      writer.flush({ timeoutMs: 1000 }).then(() => "flushed" as const),
      new Promise<"pending">((resolve) => setImmediate(() => resolve("pending"))),
    ]);
    release();
    await stopping;

    expect(outcome).toBe("flushed");
  });

  it("contains a write that throws synchronously without surfacing anything to the submitter", async () => {
    const { sink, appended } = fakeDeadLetter();
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => { unhandled.push(error); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const writer = createRunAuditSinkWriter({
        write: (() => {
          throw new Error("sink exploded synchronously");
        }) as never,
        deadLetter: sink,
        env: FAST_ENV,
      });

      writer.submit(row("task:hostile"));
      await writer.flush({ timeoutMs: 200 });

      expect(writer.stats().batchFailures).toBe(1);
      expect(writer.stats().spilledToDeadLetter).toBe(1);
      expect(appended).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("assigns a stable id at submit so a spill and its replay are the same row", async () => {
    const { sink, appended } = fakeDeadLetter();
    const { write } = controllableWrite({ fail: true });
    const writer = createRunAuditSinkWriter({ write, deadLetter: sink, env: FAST_ENV });

    writer.submit({ ...row("task:stable-id", "wi-stable"), id: "row-id-from-submit" });
    await writer.flush({ timeoutMs: 200 });

    expect(appended[0]!.row.id).toBe("row-id-from-submit");
    expect(appended[0]!.row.target).toBe("wi-stable");
  });

  it("summarizes moved counters at most once per interval", async () => {
    const warnings: string[] = [];
    let clock = 0;
    const { write } = controllableWrite();
    const writer = createRunAuditSinkWriter({
      write,
      env: FAST_ENV,
      now: () => clock,
      log: { warn: (message) => { warnings.push(message); } },
    });

    for (let index = 0; index < 5; index += 1) writer.submit(row(`task:summary-${index}`));
    clock += 5_000;
    for (let index = 0; index < 5; index += 1) writer.submit(row(`task:summary-late-${index}`));
    clock += 120_000;
    for (let index = 0; index < 5; index += 1) writer.submit(row(`task:summary-next-window-${index}`));

    const summaries = warnings.filter((line) => line.includes("[run-audit] sink accepted="));
    expect(summaries.length).toBeLessThanOrEqual(2);
    expect(summaries.length).toBeGreaterThan(0);
    await writer.flush({ timeoutMs: 200 });
  });

  it("reports pid and every accounting counter the diagnostics surface reads", async () => {
    const { write } = controllableWrite();
    const writer = createRunAuditSinkWriter({ write, env: FAST_ENV });
    writer.submit(row());
    await writer.flush({ timeoutMs: 200 });

    expect(writer.stats()).toEqual({
      pid: process.pid,
      accepted: 1,
      coalesced: 0,
      written: 1,
      batches: 1,
      batchFailures: 0,
      queueDepth: 0,
      queuePeak: 1,
      timedOut: 0,
      lateRecorded: 0,
      slowWrites: 0,
      maxLatencyMs: expect.any(Number),
      spilledToDeadLetter: 0,
      deadLetterSuppressed: 0,
      /*
      FNXC:RunAuditRowShaping 2026-12-07-04:30 (RUFU-969):
      The two dispositions a row can take that are neither written nor lost: repaired identity columns and
      an isolated row. They are part of "every accounting counter the diagnostics surface reads", which is
      what this case exists to pin — a new counter that never reached the endpoint would fail here.
      */
      identityRepaired: 0,
      rowRejected: 0,
    });
  });

  /*
  FNXC:RunAuditSink 2026-11-23-14:20 (RUFU-1093):
  The exit accounting line. RUFU-513's operator saw `spilled=0` from the mid-flight summary and concluded a
  clean run; the row was actually being spilled after that line printed. These cases pin that the process
  now names its terminal disposition AFTER shutdown decided it, that a lossy exit is marked distinct from
  a clean one, that the line fires at most once, and that it is NOT gated by the summary throttle (that
  throttle is exactly what let a one-shot process exit silent).
  */
  it("prints a clean exit line naming written=1 and no spill after stop", async () => {
    const warnings: string[] = [];
    const { write } = controllableWrite();
    const writer = createRunAuditSinkWriter({
      write,
      env: { ...FAST_ENV, FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000" },
      log: { warn: (message) => warnings.push(message) },
    });

    writer.submit(row("task:rufu1093-exit-clean"));
    await writer.stop({ timeoutMs: 200 });

    const exit = warnings.find((line) => line.includes("[run-audit] sink exit"));
    expect(exit).toBeDefined();
    expect(exit).toContain("written=1");
    expect(exit).toContain("spilled=0");
    expect(exit).toContain("suppressed=0");
    expect(exit).toContain("status=clean");
    expect(exit).toContain("reason=close");
  });

  it("marks the exit line LOSSY when the shutdown spilled or suppressed rows", async () => {
    const warnings: string[] = [];
    const { sink } = fakeDeadLetter();
    const { write } = controllableWrite({ hang: true });
    const writer = createRunAuditSinkWriter({
      write,
      deadLetter: sink,
      env: { ...FAST_ENV, FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000" },
      log: { warn: (message) => warnings.push(message) },
    });

    writer.submit(row("task:rufu1093-exit-lossy"));
    await writer.stop({ timeoutMs: 30 });

    const exit = warnings.find((line) => line.includes("[run-audit] sink exit"));
    expect(exit).toBeDefined();
    expect(exit).toContain("spilled=1");
    expect(exit).toContain("status=LOSSY");
  });

  it("prints the exit line at most once, even when both shutdown paths report", async () => {
    const warnings: string[] = [];
    const { write } = controllableWrite();
    const writer = createRunAuditSinkWriter({
      write,
      env: { ...FAST_ENV, FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000" },
      log: { warn: (message) => warnings.push(message) },
    });

    writer.submit(row("task:rufu1093-exit-once"));
    await writer.stop({ timeoutMs: 200 });
    // sink-host's abandonment fallback reports after a close that already reported; once-per-lifetime wins.
    writer.reportExit("shutdown-deadline");

    expect(warnings.filter((line) => line.includes("[run-audit] sink exit"))).toHaveLength(1);
  });

  it("prints the exit line even inside the summary throttle window, so a one-shot process cannot exit silent", async () => {
    const warnings: string[] = [];
    // A frozen clock keeps the throttle shut: the periodic summary fires once and then stays suppressed.
    let clock = 1_000_000;
    const { write } = controllableWrite();
    const writer = createRunAuditSinkWriter({
      write,
      env: { ...FAST_ENV, FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000" },
      now: () => clock,
      log: { warn: (message) => warnings.push(message) },
    });

    for (let index = 0; index < 3; index += 1) writer.submit(row(`task:rufu1093-exit-throttle-${index}`));
    await writer.stop({ timeoutMs: 200 });

    // The exit line is not the throttled summary; it bypasses logThrottled by calling the sink directly.
    const summaries = warnings.filter((line) => line.includes("[run-audit] sink accepted=")).length;
    const exit = warnings.filter((line) => line.includes("[run-audit] sink exit")).length;
    expect(summaries).toBeLessThanOrEqual(1);
    expect(exit).toBe(1);
  });
});

/*
FNXC:RunAuditRunIdCap 2026-11-24-19:26 (RUFU-881):
The sink writer is the one insert path whose rows can reach disk WITHOUT ever reaching the database - an
overflow row spills straight to the dead-letter JSONL - so the run-id bound has to be applied at accept time,
not merely at the insert. Asserting on the rows the injected write actually received is what proves it: a cap
applied further downstream would leave these assertions red.
*/
describe("run-audit sink writer run-id cap", () => {
  it("shapes an over-long run id before the batch is written and records the evidence", async () => {
    const { write, calls } = controllableWrite();
    const writer = createRunAuditSinkWriter({ write, env: FAST_ENV });
    writer.submit({ ...row(), runId: "x".repeat(RUN_AUDIT_RUN_ID_MAX_CHARS + 64) });
    await writer.flush({ timeoutMs: 200 });

    const [written] = calls[0];
    expect(written.runId).toHaveLength(RUN_AUDIT_RUN_ID_MAX_CHARS);
    expect(written.metadata).toMatchObject({
      taskId: "FN-1",
      [RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY]: RUN_AUDIT_RUN_ID_MAX_CHARS + 64,
      [RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY]: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
  });

  it("leaves a legitimate run id byte-identical and adds no evidence keys", async () => {
    const { write, calls } = controllableWrite();
    const writer = createRunAuditSinkWriter({ write, env: FAST_ENV });
    writer.submit({ ...row(), runId: "RUFU-881:builtin:coding:steps#0:step-execute#0" });
    await writer.flush({ timeoutMs: 200 });

    const [written] = calls[0];
    expect(written.runId).toBe("RUFU-881:builtin:coding:steps#0:step-execute#0");
    expect(Object.keys(written.metadata ?? {})).toEqual(["taskId"]);
  });

  it("spills an already-capped row on overflow, so the durable copy cannot outlive the cap", async () => {
    const { sink: deadLetter, appended } = fakeDeadLetter();
    const { write } = controllableWrite({ hang: true });
    const writer = createRunAuditSinkWriter({
      write,
      deadLetter,
      env: {
        ...FAST_ENV,
        FUSION_RUN_AUDIT_SINK_QUEUE_MAX: "1",
        FUSION_RUN_AUDIT_SINK_FLUSH_WINDOW_MS: "10000",
      },
    });

    writer.submit({ ...row(), runId: "a".repeat(RUN_AUDIT_RUN_ID_MAX_CHARS * 3) });
    const overflowed = writer.submit({ ...row("task:moved", "FN-2"), runId: "b".repeat(RUN_AUDIT_RUN_ID_MAX_CHARS * 3) });
    // Spilling is asynchronous; one turn settles the fake sink without draining the queue.
    await new Promise((resolve) => setImmediate(resolve));

    expect(overflowed.spilled).toBe(true);
    expect(appended).toHaveLength(1);
    expect(appended[0]!.row.runId).toHaveLength(RUN_AUDIT_RUN_ID_MAX_CHARS);
    expect(appended[0]!.row.metadata).toMatchObject({
      [RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY]: RUN_AUDIT_RUN_ID_MAX_CHARS * 3,
      [RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY]: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    await writer.stop({ timeoutMs: 1 });
  });
});
