/*
FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
One helper owns how a recorded engine-start failure changes the `/api/engine/status` payload, so the
manager-backed arm and the manager-free (`fn dashboard --no-engine`) arm cannot drift into two
opinions about the same fact.

The durable carrier is `central.project_engine_start_failure`, written by the engine process that
attempted the start. The board process runs as a separate host over the same central database, so
this is the ONLY channel between a failed start and the board's answer. The old answer came from
`lanesRunning`, which fires on leftover `merging` / `merging-pr` rows - the very rows whose
presence caused the start to fail - so a project with zero automation read as `connected: true`.

Ladder (both arms):
  - a held engine handle, a live engine singleton, or an in-flight start attempt keeps its verdict
    and carries the record as context at most (a live engine is positive proof, never an outage);
  - otherwise a recorded failure forces `connected:false` with `reason:"start-failed"` and removes
    the lane-derived liveness claim;
  - an absent record (or an unreadable central store) returns the payload unchanged: absence of
    evidence is never a claim, and a broken read must never produce `connected:false`.
*/

import type { CentralCore } from "@fusion/core";
import type { EngineStartCause } from "@fusion/engine";
import type { EngineStatusPayload, EngineStatusStartFailure } from "./server.js";

/**
 * The failure normalized to the wire shape both arms share. `at` is always an ISO-8601 instant
 * (the in-memory record stores epoch ms; the durable record stores ISO text). `failureCount` is
 * present only when the durable record carried it (the in-memory arm gets the count from the
 * manager's own backoff field instead).
 */
export interface NormalizedEngineStartFailure {
  at: string;
  stage: EngineStatusStartFailure["stage"];
  message: string;
  timedOut: boolean;
  failureCount?: number;
  /*
  FNXC:EngineStartDiagnostics 2026-12-18-17:55 (RUFU-1309):
  The closed cause plus its own evidence, carried by the manager arm's in-memory record. The
  durable row never carries them, so the manager-free arm leaves them absent - a cause is claimed
  only where it was observed.
  */
  cause?: EngineStartCause;
  lockKey?: string;
  phase?: string;
  phaseAgeMs?: number;
}

function toWireFailure(failure: NormalizedEngineStartFailure): EngineStatusStartFailure {
  return {
    at: failure.at,
    stage: failure.stage,
    message: failure.message,
    timedOut: failure.timedOut,
    /*
    FNXC:EngineStartDiagnostics 2026-12-18-17:55 (RUFU-1309):
    The classification fields ride the wire form whenever the normalized record carries them;
    absence stays absence (the durable row never carries a cause).
    */
    ...(failure.cause ? { cause: failure.cause } : {}),
    ...(failure.lockKey ? { lockKey: failure.lockKey } : {}),
    ...(failure.phase ? { phase: failure.phase } : {}),
    ...(failure.phaseAgeMs !== undefined ? { phaseAgeMs: failure.phaseAgeMs } : {}),
  };
}

/**
 * Read the project's durable engine-start failure, best-effort. Returns `null` for absent,
 * unreadable, or absent-projectId - never throws, because a central read that cannot answer must
 * fall back to today's ladder rather than claim an outage.
 */
export async function readEngineStartFailure(
  centralCore: Pick<CentralCore, "getEngineStartFailure"> | undefined,
  projectId: string | undefined,
): Promise<NormalizedEngineStartFailure | null> {
  if (!centralCore || !projectId) return null;
  try {
    if (typeof centralCore.getEngineStartFailure !== "function") return null;
    const record = await centralCore.getEngineStartFailure(projectId);
    if (!record) return null;
    return {
      at: record.at,
      stage: record.stage,
      message: record.message ?? "",
      timedOut: record.timedOut,
      failureCount: record.failureCount,
    };
  } catch {
    return null;
  }
}

/**
 * The pure demotion both status arms pass their built payload through. See the ladder above; this
 * function never invents a failure and never clears one: it only decides what a KNOWN failure does
 * to the verdict. The manager-backed arm additionally demotes its raw lane term BEFORE the
 * `connected` / `canStart` derivations read it (so the retry affordance falls out of the existing
 * derivation); this helper then re-affirms the verdict so the two arms stay identical in what a
 * recorded failure means.
 */
export function applyEngineStartFailure(
  payload: EngineStatusPayload,
  failure: NormalizedEngineStartFailure | null,
): EngineStatusPayload {
  if (!failure) return payload;
  // A held handle or a live singleton is positive proof of life: the record is not shown at all.
  if (payload.engineHandle || payload.externallyOwned) return payload;
  // A deliberately paused project keeps its verdict on the manager arm (pause also clears the
  // durable record, so this is the race-safe mirror of that rule: an intentional stop is never
  // relabelled an outage). The manager-free arm never produces this reason.
  if (payload.reason === "paused") return payload;
  // An attempt in flight keeps its verdict; the record rides as context only.
  if (payload.starting) {
    return payload.lastStartFailure ? payload : { ...payload, lastStartFailure: toWireFailure(failure) };
  }
  // Otherwise the record wins: not connected, named reason, and the lane-derived liveness claim is
  // gone (connected was the only field lanes contributed; runningAgentCount stays reported as-is).
  return { ...payload, connected: false, reason: "start-failed", lastStartFailure: toWireFailure(failure) };
}