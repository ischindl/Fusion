/*
FNXC:ChatStaleSweepShared 2026-12-10-21:45 (RUFU-144 + RUFU-510):
ONE shared body for the stale in-flight chat generation sweep, extracted from the engine's
`SelfHealingManager.reconcileStaleInFlightChatGenerations` so the 30-minute floor is enforced
wherever a project-scoped `ChatStore` can be opened - not only where a project ENGINE exists.

The gap this closes (measured 2026-10-02, central DB port 42619): four `in_flight_generation`
rows aged 7 weeks to 3 months sat in PAUSED projects, structurally invisible to the engine sweep
(`ProjectEngineManager.ensureEngine` refuses a paused project and the background reconcile
filters paused out), while the loaded-project pass honestly reported {"count":0} - the rows were
outside its scope, not inside it and exempt. Three trigger points consume this module:
  1. the engine `SelfHealingManager` sweep (unchanged behavior: it owns the audit attribution,
     the dedupe flag, and the one-shot auto-continue),
  2. the store-open pass in `TaskStore.init` (any host that opens the project store: dashboard,
     CLI, engine - no engine required),
  3. the best-effort pass in `ProjectEngineManager.pauseProject` before the engine stops.

Caller-owned split (deliberate): this module emits NO run-audit row and holds NO continuation
authority. Audit attribution (agentId/runId), the no-action dedupe flag, and the auto-continue
handoff belong to the caller, because the engine-free passes must NOT auto-continue (running an
AI continuation on a paused project contradicts pause semantics) and each emitter owns its own
audit vocabulary. The caller receives ids/counts only and decides what to record.

Accepted window (documented, not fixed here): two hosts opening the SAME paused project's store
concurrently can both see one stale row and double-materialize the interrupted assistant row.
Clear-first ordering bounds it to a rare race; no new store CAS primitive is added by RUFU-510.

Invariants ported byte-for-byte from the engine body (RUFU-144):
  - one classifier only: `chatInFlightReferenceMs` + `CHAT_IN_FLIGHT_GENERATION_STALE_MS`
    from `chat-liveness.ts` (RUFU-220 parity; never re-derived here),
  - rows with an unparseable age are NEVER cleared (unknown age is not staleness),
  - CLEAR-FIRST then materialize: a crash between the two must not duplicate the recovered row,
  - evidence = non-empty streamed text/thinking or any COMPLETED tool call; a payload with none
    stays a plain clear (nothing to resume), so `materializedCount` is legitimately lower than
    the cleared count,
  - a per-row or store-level failure is logged and never throws.
*/

import {
  CHAT_IN_FLIGHT_GENERATION_STALE_MS,
  chatInFlightReferenceMs,
} from "./chat-liveness.js";
import type {
  ChatInFlightGenerationState,
  ChatMessageCreateInput,
  ChatSession,
} from "./chat-types.js";

/**
 * Structurally-typed chat store: the real `ChatStore` satisfies it, and so do the test fakes.
 * Structurally typed (not `instanceof`) so callers and tests can pass a store-shaped double
 * without constructing a PG layer.
 */
export interface StaleInFlightChatStoreLike {
  listSessions(): Promise<ChatSession[]>;
  setInFlightGeneration(id: string, inFlightGeneration: ChatInFlightGenerationState | null): Promise<unknown>;
  addMessage(sessionId: string, input: ChatMessageCreateInput): Promise<unknown>;
}

export interface SweepStaleInFlightChatGenerationsLog {
  warn?: (message: string) => void;
  debug?: (message: string) => void;
}

export interface SweepStaleInFlightChatGenerationsDeps {
  /** The project-scoped chat store to sweep. Every clear flows through it (RLS partition intact). */
  chatStore: StaleInFlightChatStoreLike;
  /** Wall-clock epoch ms; defaults to `Date.now()` (same clock family as the classifier, RUFU-220 RN220-D). */
  nowMs?: number;
  /**
   * Called once per MATERIALIZED session (evidence-bearing clear, after the interrupted row is
   * durable). Failures are swallowed with a warn: the recovered row already stands on its own.
   * The engine passes its auto-continue handler here; engine-free passes pass nothing.
   */
  onMaterialized?: (sessionId: string) => void | Promise<void>;
  /** Optional logger; a missing logger degrades to silence, never a throw. */
  log?: SweepStaleInFlightChatGenerationsLog;
}

export interface SweepStaleInFlightChatGenerationsResult {
  /** Sessions whose flag said "generating" (candidates for the age decision). */
  candidateCount: number;
  /** Ids whose flag was actually cleared (successful `setInFlightGeneration(null)` calls). */
  clearedSessionIds: string[];
  /** Subset of the clears that materialized an interrupted assistant row (<= clearedSessionIds.length). */
  materializedCount: number;
  /** Candidates skipped because their age could not be proven (never cleared). */
  unknownAgeSkippedCount: number;
}

const noopLog: SweepStaleInFlightChatGenerationsLog = {};

function warn(log: SweepStaleInFlightChatGenerationsLog, message: string): void {
  try {
    log.warn?.(message);
  } catch {
    // A throwing logger must not escalate a logged row failure into a sweep failure.
  }
}

function debug(log: SweepStaleInFlightChatGenerationsLog, message: string): void {
  try {
    log.debug?.(message);
  } catch {
    // Same swallow rule as warn.
  }
}

/** True for the one payload shape the sweep acts on: an object whose status says "generating". */
function isGeneratingClaim(value: unknown): value is ChatInFlightGenerationState {
  return (
    !!value &&
    typeof value === "object" &&
    (value as { status?: unknown }).status === "generating"
  );
}

/**
 * Sweep one project's chat sessions, clearing and counting provably-stale in-flight generation
 * flags. Returns ids/counts only; the caller owns audit attribution and the continuation.
 *
 * FNXC:ChatStaleSweepShared 2026-12-10-21:45 (RUFU-510): a `listSessions` failure returns the
 * zero result instead of throwing - the engine-free passes run inside boot/pause paths where a
 * chat-table read must never block the host.
 */
export async function sweepStaleInFlightChatGenerations(
  deps: SweepStaleInFlightChatGenerationsDeps,
): Promise<SweepStaleInFlightChatGenerationsResult> {
  const log = deps.log ?? noopLog;
  const result: SweepStaleInFlightChatGenerationsResult = {
    candidateCount: 0,
    clearedSessionIds: [],
    materializedCount: 0,
    unknownAgeSkippedCount: 0,
  };

  let sessions: ChatSession[];
  try {
    sessions = await deps.chatStore.listSessions();
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    warn(log, `sweepStaleInFlightChatGenerations: failed to list chat sessions: ${errorMessage}`);
    return result;
  }

  const now = deps.nowMs ?? Date.now();

  for (const session of sessions) {
    const inFlight = session.inFlightGeneration;
    if (!isGeneratingClaim(inFlight)) continue;
    result.candidateCount += 1;
    const referenceMs = chatInFlightReferenceMs(inFlight, session.updatedAt);
    // Unknown age (no parseable startedAt AND no parseable updated_at): never clear.
    if (referenceMs === null) {
      result.unknownAgeSkippedCount += 1;
      continue;
    }
    if (now - referenceMs <= CHAT_IN_FLIGHT_GENERATION_STALE_MS) continue;

    const completedToolCalls = (Array.isArray(inFlight.toolCalls) ? inFlight.toolCalls : [])
      .filter((call) => call?.status === "completed")
      .map((call) => ({ toolName: call.toolName, args: call.args, isError: call.isError, result: call.result }));
    const streamedText = typeof inFlight.streamingText === "string" ? inFlight.streamingText : "";
    const streamedThinking = typeof inFlight.streamingThinking === "string" ? inFlight.streamingThinking : "";
    const hasWorkEvidence = streamedText.trim().length > 0
      || streamedThinking.trim().length > 0
      || completedToolCalls.length > 0;

    try {
      // Clear first, materialize second: a crash between the two must not duplicate the
      // recovered row on the next sweep - the honest degraded case is today's silence, not a
      // double "interrupted" message.
      await deps.chatStore.setInFlightGeneration(session.id, null);
      result.clearedSessionIds.push(session.id);
      if (hasWorkEvidence) {
        try {
          await deps.chatStore.addMessage(session.id, {
            role: "assistant",
            content: streamedText,
            thinkingOutput: streamedThinking || undefined,
            metadata: {
              interrupted: true,
              recoveredFromStaleGeneration: true,
              ...(completedToolCalls.length > 0 ? { toolCalls: completedToolCalls } : {}),
            },
          });
          result.materializedCount += 1;
          // Caller-owned continuation: a failing or absent callback must never alter the
          // recovery sweep - the recovered row already stands on its own.
          if (deps.onMaterialized) {
            try {
              await deps.onMaterialized(session.id);
            } catch (handlerErr: unknown) {
              const handlerMessage = handlerErr instanceof Error ? handlerErr.message : String(handlerErr);
              warn(log, `sweepStaleInFlightChatGenerations: onMaterialized handler failed for session ${session.id}: ${handlerMessage}`);
            }
          }
          debug(log,
            `sweepStaleInFlightChatGenerations: materialized interrupted row for chat session ${session.id} ` +
            `(text ${streamedText.length} chars, thinking ${streamedThinking.length} chars, ${completedToolCalls.length} completed tool calls)`,
          );
        } catch (err: unknown) {
          const errorMessage = err instanceof Error ? err.message : String(err);
          warn(log, `sweepStaleInFlightChatGenerations: stale flag cleared but interrupted row could not be persisted for session ${session.id}: ${errorMessage}`);
        }
      }
      debug(log,
        `sweepStaleInFlightChatGenerations: cleared stale in-flight generation for chat session ${session.id} ` +
        `(reference ${new Date(referenceMs).toISOString()}, age ${Math.round((now - referenceMs) / 60000)} min)`,
      );
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      warn(log, `sweepStaleInFlightChatGenerations: failed to clear session ${session.id}: ${errorMessage}`);
    }
  }

  return result;
}