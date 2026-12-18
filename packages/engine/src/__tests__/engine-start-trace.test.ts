/*
FNXC:EngineStartDiagnostics 2026-12-18-16:45 (RUFU-1309):
The measured defect this suite guards: a 600 s hang and a 72 s real advisory-lock holder
produced the SAME two outward lines, so the two states were indistinguishable from outside.
These cases pin the invariant over the WHOLE closed cause set - pairwise sentence distinctness,
per-cause evidence, the structural lock fallback, credential redaction, the trail ceiling, and
the stale-token guard - not just the reported pair.
*/
import { describe, it, expect } from "vitest";
import { SchemaMutationLockTimeoutError } from "@fusion/core";
import {
  MAX_START_PHASE_TRAIL_ENTRIES,
  PARTITION_RECONCILIATION_PHASE,
  classifyEngineStartFailure,
  createEngineStartTrace,
  describeEngineStartFailure,
  type ClassifiedEngineStartFailure,
  type EngineStartTrace,
} from "../project/engine-start-trace.js";

/** The partition-refusal sentence shape `describePartitionReconciliationRefusal` writes. */
const PARTITION_REFUSAL =
  "startup-factory: refusing project /srv/x; project partition reconciliation failed for local-a -> proj_b (cause: ambiguous; fallback rows: 3)";

function traceWith(
  records: Array<{ phase: string; outcome: "ok" | "refused" | "unproven" }>,
  token = 7,
): EngineStartTrace {
  const trace = createEngineStartTrace({ token, startedAt: 1_000, now: () => 2_000 });
  for (const rec of records) trace.record(token, rec);
  return trace;
}

describe("classifyEngineStartFailure", () => {
  it("maps each of the four conditions to its own cause and evidence", () => {
    // (a) foreign advisory-lock holder.
    const lock = classifyEngineStartFailure({
      error: new SchemaMutationLockTimeoutError("fusion:sqlite-migration-state", 20_000, new Error("55P03")),
      timedOut: false,
    });
    expect(lock).toEqual({ cause: "advisory-lock-wait", lockKey: "fusion:sqlite-migration-state" });

    // (b) store refuses to open: the partition-refusal throw, no phase evidence of its own.
    const partition = classifyEngineStartFailure({ error: new Error(PARTITION_REFUSAL), timedOut: false });
    expect(partition.cause).toBe("store-open-refused");
    expect(partition.cause === "store-open-refused" && partition.phase).toBe(PARTITION_RECONCILIATION_PHASE);
    expect(partition.cause === "store-open-refused" && partition.reason).toContain("refusing project");

    // (c) deadline reached without evidence.
    const deadline = classifyEngineStartFailure({
      error: new Error("Engine start for project proj_x did not settle within 600000ms (stuck at stage: startup-concurrency)"),
      trace: traceWith([{ phase: "connect", outcome: "ok" }, { phase: "applySchema", outcome: "ok" }]),
      timedOut: true,
    });
    expect(deadline.cause).toBe("unproven-deadline");
    expect(deadline.cause === "unproven-deadline" && deadline.lastPhase).toBe("applySchema");
    expect(deadline.cause === "unproven-deadline" && deadline.lastPhaseAgeMs).toBe(1_000);

    // (d) failure outside the store boot trail.
    const runtime = classifyEngineStartFailure({ error: new Error("singleton socket refused"), timedOut: false });
    expect(runtime).toEqual({ cause: "runtime-refused", message: "singleton socket refused" });
  });

  it("classifies a rejection with refused-phase evidence as store-open-refused naming that phase", () => {
    const classified = classifyEngineStartFailure({
      error: new Error("connection terminated unexpectedly"),
      trace: traceWith([
        { phase: "connect", outcome: "ok" },
        { phase: "schemaBackend", outcome: "refused" },
      ]),
      timedOut: false,
      stage: "runtime-start",
    });
    expect(classified.cause).toBe("store-open-refused");
    expect(classified.cause === "store-open-refused" && classified.phase).toBe("schemaBackend");
  });

  it("refuses refused-phase evidence at a non-store-capable stage (runtime-refused)", () => {
    const classified = classifyEngineStartFailure({
      error: new Error("scheduler exploded"),
      trace: traceWith([{ phase: "connect", outcome: "refused" }]),
      timedOut: false,
      stage: "singleton-acquire",
    });
    expect(classified.cause).toBe("runtime-refused");
  });

  it("keys the lock class on the typed identity AND on a structural lockKey fallback", () => {
    // Structural: a re-wrapped or re-created lock error that is not the typed instance.
    const structural = Object.assign(new Error("waited too long for the fusion:schema-applier advisory lock"), {
      lockKey: "fusion:schema-applier",
    });
    const classified = classifyEngineStartFailure({ error: structural, timedOut: false });
    expect(classified).toEqual({ cause: "advisory-lock-wait", lockKey: "fusion:schema-applier" });

    // A transport failure must NEVER be labelled a lock wait: no lockKey, no lock wording.
    const transport = classifyEngineStartFailure({
      error: new Error("CONNECTION_ENDED while reading from the server"),
      timedOut: false,
    });
    expect(transport.cause).toBe("runtime-refused");
  });

  it("reports a deadline with no phase evidence as unproven-deadline with null last phase", () => {
    const classified = classifyEngineStartFailure({ timedOut: true });
    expect(classified).toEqual({
      cause: "unproven-deadline",
      lastPhase: null,
      lastPhaseOutcome: null,
      lastPhaseAgeMs: null,
    });
  });
});

describe("describeEngineStartFailure", () => {
  const failures: ClassifiedEngineStartFailure[] = [
    { cause: "advisory-lock-wait", lockKey: "fusion:sqlite-migration-state" },
    { cause: "store-open-refused", phase: "partitionReconciliation", reason: PARTITION_REFUSAL },
    { cause: "unproven-deadline", lastPhase: "applySchema", lastPhaseOutcome: "ok", lastPhaseAgeMs: 4_200 },
    { cause: "runtime-refused", message: "singleton socket refused" },
  ];

  function sentenceFor(failure: ClassifiedEngineStartFailure): string {
    return describeEngineStartFailure({ failure, projectId: "proj_aaa", ageMs: 600_000 });
  }

  it("produces pairwise-distinct sentences over the WHOLE closed cause set", () => {
    const sentences = failures.map(sentenceFor);
    for (let i = 0; i < sentences.length; i += 1) {
      for (let j = i + 1; j < sentences.length; j += 1) {
        expect(
          sentences[i],
          `cause ${failures[i].cause} and ${failures[j].cause} share a sentence`,
        ).not.toBe(sentences[j]);
      }
    }
  });

  it("names the lock key in the lock-wait sentence and never reads as a transport outage", () => {
    const lock = sentenceFor(failures[0]);
    expect(lock).toContain("fusion:sqlite-migration-state");
    expect(lock).toContain("advisory-lock-wait");
    // A lock timeout proves the transport was alive: the sentence must not borrow outage wording.
    expect(lock).not.toContain("runtime-refused");
    expect(lock).not.toContain("outage");
  });

  it("keeps the real refusal reason for a partition refusal and does not read as a lock wait", () => {
    const partition = sentenceFor(failures[1]);
    expect(partition).toContain("refusing project");
    expect(partition).toContain("store-open-refused");
    expect(partition).not.toContain("advisory-lock-wait");
  });

  it("states the absence of evidence for a deadline with no phase trail", () => {
    const deadline = describeEngineStartFailure({
      failure: { cause: "unproven-deadline", lastPhase: null, lastPhaseOutcome: null, lastPhaseAgeMs: null },
      projectId: "proj_aaa",
      ageMs: 600_000,
    });
    expect(deadline).toContain("no phase evidence");
    // It must not invent a phase from the stage name.
    expect(deadline).not.toContain("startup-concurrency");
  });

  it("names the last observed phase and its age when the deadline had evidence", () => {
    const deadline = sentenceFor(failures[2]);
    expect(deadline).toContain("applySchema");
    expect(deadline).toContain("4200ms");
    expect(deadline).toContain("unproven-deadline");
  });

  it("names no store phase in the runtime-refused sentence", () => {
    const runtime = sentenceFor(failures[3]);
    expect(runtime).toContain("runtime-refused");
    for (const phase of ["connect", "applySchema", "schemaBackend", "taskStore.construct", "settings-read"]) {
      expect(runtime).not.toContain(phase);
    }
  });

  it("carries the attempt age in every sentence", () => {
    for (const failure of failures) {
      expect(sentenceFor(failure)).toContain("attempt age 600000ms");
    }
  });

  it("redacts credential material: no sentence contains the password or the host of an embedded connection string", () => {
    const dirty =
      "Can't reach the database postgres://user:s3cret@db.internal:5432/fusion (connection refused)";
    // Generic dirty error with no trace evidence -> runtime-refused.
    const runtime = classifyEngineStartFailure({ error: new Error(dirty), timedOut: false });
    expect(describeEngineStartFailure({ failure: runtime, projectId: "proj_aaa", ageMs: 1_000 }))
      .not.toContain("s3cret");
    expect(runtime.cause === "runtime-refused" && runtime.message).not.toContain("s3cret");

    // A store-open refusal whose reason carries a connection string: the password is redacted
    // on the record, and the sentence never echoes non-partition reasons at all.
    const store = classifyEngineStartFailure({
      error: new Error(`connect failed: ${dirty}`),
      trace: traceWith([{ phase: "connect", outcome: "refused" }]),
      timedOut: false,
    });
    expect(store.cause).toBe("store-open-refused");
    const sentence = describeEngineStartFailure({ failure: store, projectId: "proj_aaa", ageMs: 1_000 });
    expect(sentence).not.toContain("s3cret");
    expect(sentence).not.toContain("db.internal");
  });
});

describe("EngineStartTrace retention", () => {
  it("bounds the trail: 200 appends leave at most the ceiling, oldest dropped, newest kept", () => {
    const trace = createEngineStartTrace({ token: 1, startedAt: 0, now: () => 500 });
    for (let i = 0; i < 200; i += 1) {
      trace.record(1, { phase: `phase-${i}`, outcome: "ok" });
    }
    const snapshot = trace.snapshot();
    expect(snapshot.length).toBe(MAX_START_PHASE_TRAIL_ENTRIES);
    expect(snapshot[0].phase).toBe(`phase-${200 - MAX_START_PHASE_TRAIL_ENTRIES}`);
    expect(snapshot[snapshot.length - 1].phase).toBe("phase-199");
  });

  it("ignores a record carrying a superseded attempt token", () => {
    const trace = createEngineStartTrace({ token: 2, startedAt: 0 });
    expect(trace.record(1, { phase: "stale", outcome: "ok" })).toBe(false);
    expect(trace.snapshot()).toEqual([]);
    expect(trace.record(2, { phase: "current", outcome: "ok" })).toBe(true);
    expect(trace.snapshot()).toHaveLength(1);
  });

  it("exposes lastObserved and lastRefused independently", () => {
    const trace = traceWith([
      { phase: "connect", outcome: "ok" },
      { phase: "schemaBackend", outcome: "refused" },
      { phase: "settings-read", outcome: "ok" },
    ]);
    expect(trace.lastObserved()?.phase).toBe("settings-read");
    expect(trace.lastRefused()?.phase).toBe("schemaBackend");
  });
});