/*
FNXC:MergeLaneEvidence 2026-12-16-11:25 (RUFU-1289):
The merge lane's transcript-pointer recorder. RUFU-864 merged for 50 minutes with zero transcript
directories for any ai-merge path while four executor lanes wrote live transcripts in the same window:
the lane runs real agent sessions but never recorded where their transcripts live, so "is the merge
doing real work?" had no readable answer. Each merge-lane session creation records one bounded pointer
on the card's `mergeDetails` — or an explicit absence marker when the runtime captured none. The
engine never synthesizes a path: an absent `sessionFile` becomes the marker, never a guess.

Every write is fail-soft: the pointer is diagnostic evidence, so a store failure must never fail or
delay the merge that owns the session.
*/
import type { MergeSessionPointer, Task, TaskStore } from "@fusion/core";

/** Upper bound on retained pointers; the oldest is dropped past it (bounded card JSON column). */
export const MERGE_SESSION_POINTER_MAX = 8;

/**
 * Explicit runtime-absence marker. Distinct from a path shape so readers can tell "the runtime
 * captured none" from "we do not know" without string heuristics, and `runtimeCaptured` carries the
 * same fact structurally.
 */
export const MERGE_TRANSCRIPT_ABSENT_MARKER = "[runtime delivered no transcript pointer]";

/**
 * Build one pointer. A non-empty `sessionFile` is recorded verbatim; anything else (absent, null,
 * blank) becomes the absence marker with `runtimeCaptured: false`. No path is ever invented.
 */
export function buildMergeSessionPointer(input: {
  role: string;
  sessionFile?: string | null;
  runtimeId?: string | null;
  cwd?: string | null;
  startedAt?: string;
}): MergeSessionPointer {
  const captured = typeof input.sessionFile === "string" && input.sessionFile.trim() !== "";
  return {
    role: input.role,
    sessionFile: captured ? (input.sessionFile as string).trim() : MERGE_TRANSCRIPT_ABSENT_MARKER,
    ...(typeof input.runtimeId === "string" && input.runtimeId.trim() !== "" ? { runtimeId: input.runtimeId.trim() } : {}),
    ...(typeof input.cwd === "string" && input.cwd.trim() !== "" ? { cwd: input.cwd.trim() } : {}),
    startedAt: input.startedAt ?? new Date().toISOString(),
    runtimeCaptured: captured,
  };
}

/**
 * Record one pointer under the task's atomic updater: read the current list, append, drop the oldest
 * past the bound, write back. Fail-soft: returns false on any store failure and never throws into
 * the merge that owns the session.
 */
export async function recordMergeSessionPointer(
  store: Pick<TaskStore, "updateTaskAtomic" | "logEntry">,
  taskId: string,
  pointer: MergeSessionPointer,
): Promise<boolean> {
  try {
    const updated = await store.updateTaskAtomic(taskId, (current: Task) => {
      const existing = Array.isArray(current.mergeDetails?.mergeSessionPointers)
        ? current.mergeDetails!.mergeSessionPointers!
        : [];
      const next = [...existing, pointer].slice(-MERGE_SESSION_POINTER_MAX);
      return { mergeDetails: { ...(current.mergeDetails ?? {}), mergeSessionPointers: next } };
    });
    if (updated === null || updated === undefined) return false;
    // Mirror onto History so the pointer is readable without reading the JSON column.
    const detail = pointer.runtimeCaptured ? pointer.sessionFile : MERGE_TRANSCRIPT_ABSENT_MARKER;
    await store.logEntry(taskId, `[merge-session] ${pointer.role} transcript: ${detail}`);
    return true;
  } catch {
    return false;
  }
}