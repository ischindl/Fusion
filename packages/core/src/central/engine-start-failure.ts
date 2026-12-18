/*
FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
Shared vocabulary for the durable per-project engine-start failure record
(`central.project_engine_start_failure`). The board and the engine are separate processes, so the
failure record must live in a store both can read; this module is the type and bound contract both
sides compile against. The stage union MIRRORS the engine's `EngineStartStage` (defined in
ProjectEngineManager); the engine derives its union from here so the two cannot drift (compile-time
identity, not a repeated literal list).

This is deliberately NOT a task-row or per-task JSON carrier: engine failure state on a task row
was a named refusal condition of RUFU-1268, and the central registry table with a cascade FK is the
established shape (project_health, central activity log).
*/

/**
 * The closed stage vocabulary of a recorded engine-start failure. Mirrors the engine's
 * `EngineStartStage` union (project-engine-manager.ts): the awaited boundaries inside `createAndStart`
 * plus `complete`. A stage that is not in this set is unrepresentable on the durable row.
 */
export type EngineStartFailureStage =
  | "registry-read"
  | "working-directory"
  | "startup-concurrency"
  | "singleton-acquire"
  | "runtime-start"
  | "started-hook"
  | "complete";

/**
 * The durable per-project engine-start failure record as stored in
 * `central.project_engine_start_failure` and read by both board surfaces.
 *
 * Timestamps are ISO-8601 text (central's text-timestamp convention, same as `project_health`).
 * `failureCount` is the consecutive-failure count the writing process computed from its own backoff
 * counter; `firstFailedAt` anchors when the streak began and is never reset by a later failure.
 */
export interface EngineStartFailureRecord {
  projectId: string;
  /** ISO-8601 instant of the most recent failed attempt. */
  at: string;
  /** ISO-8601 instant of the first failure in the current streak. */
  firstFailedAt: string;
  /** ISO-8601 instant of the last row write. */
  updatedAt: string;
  /** The awaited boundary the failed attempt was blocked on. */
  stage: EngineStartFailureStage;
  /** Stringified error message, already bounded to {@link ENGINE_START_FAILURE_MESSAGE_MAX_LENGTH}. */
  message: string | null;
  /** True when the failure was the writing process's own bounded-wait deadline, not a rejection. */
  timedOut: boolean;
  /** Consecutive failed attempts (the writer's backoff counter). */
  failureCount: number;
  /** Hostname of the process that recorded the failure, when known. */
  host: string | null;
  /** PID of the process that recorded the failure, when known. */
  pid: number | null;
}

/**
 * The write-seam input: everything the writer knows at the moment of failure. The record identity
 * (projectId) and the ISO instants are composed by the CentralCore method.
 */
export interface EngineStartFailureInput {
  /** The awaited boundary the failed attempt was blocked on. */
  stage: EngineStartFailureStage;
  /** Stringified error message; truncated to the bound by the write seam. */
  message: string;
  /** True when the failure was the writer's own bounded-wait deadline. */
  timedOut: boolean;
  /** Consecutive failed attempts from the writer's backoff counter. */
  failureCount: number;
  /** Hostname of the recording process (optional). */
  host?: string;
  /** PID of the recording process (optional). */
  pid?: number;
}

/**
 * Code-owned message bound: an error message can carry a whole stack-shaped body, and the durable row
 * is read by surfaces that render it (banner, CLI line). 500 code points is the operator-readable
 * bound; truncation happens at the write seam, never at read time, so what is stored is what renders.
 */
export const ENGINE_START_FAILURE_MESSAGE_MAX_LENGTH = 500;

/** Truncate a failure message to the code-owned bound. Never throws; preserves surrogate pairs. */
export function truncateEngineStartFailureMessage(message: string): string {
  if (message.length <= ENGINE_START_FAILURE_MESSAGE_MAX_LENGTH) return message;
  return message.slice(0, ENGINE_START_FAILURE_MESSAGE_MAX_LENGTH);
}