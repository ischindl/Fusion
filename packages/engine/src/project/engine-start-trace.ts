/*
FNXC:EngineStartDiagnostics 2026-12-18-16:35 (RUFU-1309):
One condition, one sentence. A lane start that cannot come up must say WHICH condition it is -
a foreign advisory-lock holder (naming the lock), a store boot that refused (naming the phase),
a deadline reached without evidence (saying so), or a failure outside the store boot trail - and
no two conditions in the closed cause set may share a sentence. Measured 2026-12-02 on the prod
engine host: a 600 s hang and a 72 s real lock holder produced the SAME two outward lines, so
the only remedy an operator could see was a full engine restart.

The trail is bounded (MAX_START_PHASE_TRAIL_ENTRIES, drop-oldest) because the manager outlives
every attempt: an unbounded collection would grow for the process lifetime. It is keyed by the
attempt token so a late event from an abandoned attempt can never append to a successor's trail.
Every sentence carries the attempt age and is built from the closed cause plus its own evidence
only - no raw error text is echoed into a sentence, so credential material embedded in an error
message cannot reach the log through this module (redactConnectionString still guards every text
field that is carried on the classified record).
*/

import {
  SchemaMutationLockTimeoutError,
  redactConnectionString,
  type EngineStartFailureStage,
} from "@fusion/core";

/** How a recorded phase ended: completed, refused (ok:false), or the attempt never proved it. */
export type EngineStartPhaseOutcome = "ok" | "refused" | "unproven";

/** One recorded boot phase inside a single start attempt. */
export interface EngineStartPhaseRecord {
  /** The boot phase name (a plain string; core's BootStage vocabulary, never renamed here). */
  readonly phase: string;
  readonly outcome: EngineStartPhaseOutcome;
  /** Wall-clock milliseconds since the attempt began when the record was taken. */
  readonly ageMs: number;
  /** Wall-clock milliseconds since epoch when the record was taken. */
  readonly atMs: number;
}

/*
FNXC:EngineStartDiagnostics 2026-12-18-16:35 (RUFU-1309):
A collection with no stated ceiling is not acceptable on a manager that outlives every attempt,
so the ceiling is a code-owned constant with drop-oldest eviction. 24 entries cover a full boot
phase sequence (resolveDatabaseOptions, schemaBackend, connect, applySchema, sqliteAutoMigration,
partitionReconciliation, projectIdentity, connectionRebind, taskStore.construct, taskStore.init,
backupSettingsMigration, factory.total, settings-read) with headroom for retries; beyond that the
oldest entries are the least diagnostic.
*/
export const MAX_START_PHASE_TRAIL_ENTRIES = 24;

/** Bounded, per-attempt trail of recorded boot phases. */
export interface EngineStartTrace {
  /**
   * Append a record. A record carrying a superseded attempt token is IGNORED (returns false):
   * a late event from an abandoned attempt must never append to a successor's trail.
   */
  record(token: number, rec: { phase: string; outcome: EngineStartPhaseOutcome }): boolean;
  /** A copy of the trail, oldest first. */
  snapshot(): EngineStartPhaseRecord[];
  /** The chronologically last recorded phase, or undefined when nothing was observed. */
  lastObserved(): EngineStartPhaseRecord | undefined;
  /** The chronologically last phase recorded with outcome "refused", or undefined. */
  lastRefused(): EngineStartPhaseRecord | undefined;
}

/**
 * Create a trace owned by one attempt. `startedAt` anchors the per-record `ageMs`; `token` is the
 * attempt token every accepted record must carry.
 */
export function createEngineStartTrace(options: {
  token: number;
  startedAt: number;
  now?: () => number;
}): EngineStartTrace {
  const now = options.now ?? Date.now;
  const entries: EngineStartPhaseRecord[] = [];
  return {
    record(token, rec) {
      if (token !== options.token) return false;
      const atMs = now();
      entries.push({
        phase: rec.phase,
        outcome: rec.outcome,
        ageMs: Math.max(0, atMs - options.startedAt),
        atMs,
      });
      // Drop-oldest eviction: the ceiling is the invariant, never an allocation detail.
      if (entries.length > MAX_START_PHASE_TRAIL_ENTRIES) {
        entries.splice(0, entries.length - MAX_START_PHASE_TRAIL_ENTRIES);
      }
      return true;
    },
    snapshot() {
      return entries.map((entry) => ({ ...entry }));
    },
    lastObserved() {
      return entries.length > 0 ? { ...entries[entries.length - 1] } : undefined;
    },
    lastRefused() {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i].outcome === "refused") return { ...entries[i] };
      }
      return undefined;
    },
  };
}

/**
 * The closed set of reasons a lane start cannot come up. Exactly one cause per condition; the
 * sentence builder emits one distinct sentence per cause, and no cause may be claimed without
 * its own evidence.
 */
export type EngineStartCause =
  | "advisory-lock-wait"
  | "store-open-refused"
  | "unproven-deadline"
  | "runtime-refused";

/**
 * The stages at which a store boot can be running (the capacity probe and the engine runtime's
 * own store boot). Refused-phase evidence only attributes a failure to the store at these stages;
 * at any other stage the failure happened outside the store boot trail.
 */
export const STORE_CAPABLE_START_STAGES: readonly EngineStartFailureStage[] = [
  "startup-concurrency",
  "runtime-start",
];

/** A classified failure; each variant carries ONLY its own evidence. */
export type ClassifiedEngineStartFailure =
  | { cause: "advisory-lock-wait"; lockKey: string }
  | { cause: "store-open-refused"; phase: string; reason: string }
  | {
    cause: "unproven-deadline";
    lastPhase: string | null;
    lastPhaseOutcome: EngineStartPhaseOutcome | null;
    lastPhaseAgeMs: number | null;
  }
  | { cause: "runtime-refused"; message: string };

/*
FNXC:EngineStartDiagnostics 2026-12-18-16:35 (RUFU-1309):
The partition-refusal literal is the SAME sentence `describePartitionReconciliationRefusal`
writes (packages/core/src/postgres/migration-stamping.ts); that wording is an RUFU-1326 contract
this module only reads. Matching the literal is how a partition refusal stays attributable when
the factory's throw site carries no phase evidence of its own - and why its sentence may safely
carry the refusal text: the refusal is built from the project root and project ids and carries
no connection material.
*/
const PARTITION_RECONCILIATION_FAILURE_LITERAL = "project partition reconciliation failed";

/** The phase name the core factory emits for partition identity/reconciliation refusals. */
export const PARTITION_RECONCILIATION_PHASE = "partitionReconciliation";

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "";
}

function isLockTimeoutError(error: unknown): error is SchemaMutationLockTimeoutError {
  return error instanceof SchemaMutationLockTimeoutError;
}

/*
FNXC:EngineStartDiagnostics 2026-12-18-16:35 (RUFU-1309):
Structural fallback for the lock class: an error that is not the typed instance (a driver error
re-wrapped across a package boundary, or a test double that re-created the class) still carries
its `lockKey` property and its "advisory lock" wording. Keying on BOTH keeps a transport failure
from being labelled a lock wait: a lock timeout proves the transport was alive, and a sentence
must never borrow the lock wording for another condition.
*/
function hasStructuralLockShape(error: unknown): error is { lockKey: string; message: string } {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { lockKey?: unknown; message?: unknown };
  return (
    typeof candidate.lockKey === "string"
    && typeof candidate.message === "string"
    && candidate.message.includes("advisory lock")
  );
}

/**
 * Classify why a lane start did not come up. Precedence, stated and enforced (code order):
 *
 * 1. A lock timeout (typed or structural) outranks every transport wording - a lock timeout
 *    proves the transport was alive, so it is never labelled an outage. The deadline's
 *    synthetic carrier never matches this rule: its message names no lock.
 * 2. A partition-refusal error is a store-open refusal naming the partition phase, even when
 *    the factory's throw site emitted no phase event of its own.
 * 3. The manager's own deadline (`timedOut`) is `unproven-deadline`. The deadline path always
 *    synthesises its own EngineStartTimeoutError carrier, so this rule only ever sees the
 *    deadline's own evidence; the sentence reports the last phase actually observed -
 *    including when that phase was a refusal - or states that no phase evidence exists at
 *    all. A deadline is never labelled store-open from stale trail evidence: claiming a
 *    store refusal the process did not observe is the exact false claim this module exists
 *    to prevent.
 * 4. A REJECTION with refused-phase evidence in the trail at a store-capable stage is a
 *    store-open refusal naming that phase: a refusal carrying evidence is never laundered
 *    into the deadline classification. A successful capacity probe's `ok` phases never
 *    manufacture this evidence.
 * 5. Anything else is `runtime-refused`: the failure is outside the store boot phase trail.
 */
export function classifyEngineStartFailure(input: {
  error?: unknown;
  trace?: EngineStartTrace;
  timedOut: boolean;
  /** The stage the attempt was blocked on; narrows refused-phase evidence to store-capable stages. */
  stage?: EngineStartFailureStage;
}): ClassifiedEngineStartFailure {
  const { error, trace, timedOut } = input;
  const hasError = error !== undefined && error !== null;
  const text = hasError ? errorText(error) : "";

  // 1. Lock timeout (typed identity, then structural fallback).
  if (hasError && isLockTimeoutError(error)) {
    return { cause: "advisory-lock-wait", lockKey: error.lockKey };
  }
  if (hasError && hasStructuralLockShape(error)) {
    return { cause: "advisory-lock-wait", lockKey: error.lockKey };
  }

  // 2. Partition refusal (the refusal literal the core factory writes).
  if (hasError && text.includes(PARTITION_RECONCILIATION_FAILURE_LITERAL)) {
    return {
      cause: "store-open-refused",
      phase: PARTITION_RECONCILIATION_PHASE,
      reason: redactConnectionString(text),
    };
  }

  // 4. The manager's own deadline is the unproven-deadline case, even if an error object
  //    accompanies it (the deadline synthesises EngineStartTimeoutError as its carrier).
  if (timedOut) {
    const last = trace?.lastObserved();
    return {
      cause: "unproven-deadline",
      lastPhase: last ? last.phase : null,
      lastPhaseOutcome: last ? last.outcome : null,
      lastPhaseAgeMs: last ? last.ageMs : null,
    };
  }

  // 3. A rejection with refused-phase evidence at a store-capable stage.
  if (hasError && trace) {
    const storeCapable =
      input.stage === undefined || STORE_CAPABLE_START_STAGES.includes(input.stage);
    const refused = storeCapable ? trace.lastRefused() : undefined;
    if (refused) {
      return {
        cause: "store-open-refused",
        phase: refused.phase,
        reason: redactConnectionString(text),
      };
    }
  }

  // 5. Everything else happened outside the store boot phase trail.
  return { cause: "runtime-refused", message: redactConnectionString(text) };
}

/**
 * One sentence per cause. The sentences are pairwise distinct over the whole closed set by
 * construction: each names its cause token and carries only its own evidence (lock key / refused
 * phase / last observed phase / none). The runtime-refused sentence names no store phase, so a
 * non-store failure can never borrow the store sentence.
 *
 * Credential safety is structural: no sentence echoes a raw error message. The one exception is
 * the partition refusal text, which is built from the project root and project ids and carries
 * no connection material; it is additionally passed through `redactConnectionString`.
 */
export function describeEngineStartFailure(input: {
  failure: ClassifiedEngineStartFailure;
  projectId: string;
  ageMs: number;
}): string {
  const { failure, projectId, ageMs } = input;
  const age = `attempt age ${Math.max(0, Math.round(ageMs))}ms`;
  switch (failure.cause) {
    case "advisory-lock-wait":
      return (
        `Engine start for project ${projectId} failed (cause=advisory-lock-wait): another session ` +
        `is holding the ${failure.lockKey} advisory lock (${age}); the start waited on a foreign ` +
        `lock holder, this is not a store-open refusal and not a deadline`
      );
    case "store-open-refused": {
      // The refusal text is appended only for the partition refusal, whose wording is an
      // RUFU-1326 contract built from root/ids alone and therefore credential-free by
      // construction; any other reason stays on the failure record, never in the sentence.
      const refusalClause = failure.reason.includes(PARTITION_RECONCILIATION_FAILURE_LITERAL)
        ? `: ${failure.reason}`
        : "";
      return (
        `Engine start for project ${projectId} failed (cause=store-open-refused): phase ` +
        `"${failure.phase}" refused to open the project store (${age})${refusalClause}`
      );
    }
    case "unproven-deadline": {
      const observed = failure.lastPhase !== null
        ? `; last observed phase "${failure.lastPhase}" (outcome: ${failure.lastPhaseOutcome}, ` +
          `age ${Math.max(0, Math.round(failure.lastPhaseAgeMs ?? 0))}ms)`
        : "; no phase evidence was produced before the deadline";
      return (
        `Engine start for project ${projectId} failed (cause=unproven-deadline): no evidence ` +
        `of where the process was${observed} (${age})`
      );
    }
    case "runtime-refused":
      return (
        `Engine start for project ${projectId} failed (cause=runtime-refused): the failure is ` +
        `outside the store boot phase trail - no store phase refused (${age})`
      );
  }
}