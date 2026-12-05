/*
FNXC:MemoryCaptureCursor 2026-11-24-18:15 (RUFU-978):
Why this module exists, and why the in-memory Set stays.

The defect: the ONLY thing that stopped a task's agent-log transcript from being uploaded to
the memory backend twice was `capturedMemoryTaskIds`, a process-local `Set` on the executor
(`task-executor-state.ts`). A process restart empties it, so the next capture seam re-uploaded
the WHOLE transcript plus a second terminal anchor; measured on the operator's Stash instance
that is ~4.7M re-uploaded rows in `fusion-task-*` sessions. The same mark read the other way:
a task whose capture already ran could never deliver log lines produced AFTER that capture.
Both halves are one missing fact — the position the backend already confirmed — so the fix is
one position record, not a second dedupe.

Why the Set is NOT removed: it is a *concurrency* guard, not a content dedupe. The trigger is
async, and two seams (completion, terminal-failure) can fire for one task within the same tick;
the Set's `has` -> `add` pair runs synchronously BEFORE the first `await`, which is exactly the
window a durable read cannot close (the read itself is an await). The cursor is the *position*
record. One guard each: the Set answers "is a capture already in flight for this task in this
process", the cursor answers "which entries has the backend confirmed storing". Folding them
together, or adding any third mechanism (a Stash-side unique index, a read-side collapse, a
content-hash set), would be two code paths for one invariant, which the operator excluded.

Why the cursor rides `task.sourceMetadata` at KEY level: the RUFU-246 / RUFU-273 / RUFU-393
precedent (`packages/core/src/tasks/wip-admission-park.ts`) — the carrier is already persisted
on every storage backend including the PostgreSQL task row, so a second engine node re-capturing
the same task reads the SAME position, which a local file or a local `Map` could never do. A key
-level `sourceMetadataPatch` keeps `duplicateOfTaskIds`, `handoffFrom`, and every other
provenance key alive; a wholesale `sourceMetadata` write would orphan them, and
`sourceMetadataPatch: null` wipes the field outright. It is deliberately NOT registered in
`BOARD_SOURCE_METADATA_KEYS`: it is a byte counter, not a board chip, so it belongs on neither
the card face nor the board feed.

Read-side posture is fail-open like every other episode reader here: an unreadable or foreign
value degrades to "first capture" (entries 0), never a throw and never a skip. A cursor that
cannot be read must cost at worst one re-upload, because the failure it replaces — losing the
tail of a transcript — is unrecoverable while a duplicate is only noise.
*/

/** The metadata key this module owns. No other file may spell this literal. */
export const MEMORY_CAPTURE_CURSOR_METADATA_KEY = "memoryCaptureCursor";

/**
 * How far a task's agent-log has been confirmed into the memory backend.
 *
 * `entries` is a count of AGENT-LOG ENTRIES (not events) consumed from the start of the array,
 * and it always lands on an event boundary — an event is only ever emitted for a whole run of
 * entries, so a cursor can never split a glued `text` run half-stored, half-lost. It is not a
 * byte offset and not a line number, because `pruneAgentLogFiles` rewrites `agent-log.jsonl`
 * and entry indices are therefore not a durable identity; that is why a log that has SHRUNK
 * under the cursor must neither rewind nor over-skip (see the trigger's shrink guard).
 *
 * `anchorKind` records which terminal anchor the backend confirmed. It is the seam's identity
 * (`completion` / `failure`), never a `task.status` read — the engine never writes "done" onto
 * the row, so a status-derived anchor inverts the RUFU-068 contract. A null here means "no
 * anchor is known to be stored", which is what makes a re-fire still deliver the anchor instead
 * of silently losing the terminal marker.
 */
export type TaskMemoryCaptureCursor = {
  entries: number;
  anchorKind: "completion" | "failure" | null;
  /**
   * FNXC:StashSessionClose 2026-12-05-16:25 (RUFU-1361):
   * Whether Stash has confirmed storing this session's `session_end` close event. It lives on
   * this record rather than beside it because it is the same fact in the same tense — "the backend
   * confirmed storing this" — and RUFU-978's premise was that this seam needs ONE position record,
   * not two that can disagree. False is the only safe reading of an absent value: a close that
   * cannot be proven stored is re-offered, and Stash's identity upsert absorbs the copy.
   */
  sessionEnd: boolean;
  at: string;
};

const ANCHOR_KINDS: readonly ("completion" | "failure")[] = ["completion", "failure"];

/**
 * Normalize an untrusted stored value into a cursor, never throwing.
 *
 * Every field is validated rather than trusted because the row is hand-editable JSON and may
 * have been written by an older or a foreign writer: a negative, fractional, non-finite or
 * non-numeric `entries` becomes 0 (an absurd position would silently skip real content), a
 * non-member `anchorKind` becomes null (an unknown anchor claim must not suppress the anchor),
 * and `at` is carried only when it is a string. "Unreadable" therefore means "first capture",
 * which is the only degradation that cannot lose transcript content.
 */
export function readMemoryCaptureCursor(
  sourceMetadata: Record<string, unknown> | undefined,
): TaskMemoryCaptureCursor {
  const raw = sourceMetadata?.[MEMORY_CAPTURE_CURSOR_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { entries: 0, anchorKind: null, sessionEnd: false, at: "" };
  }
  const candidate = raw as Partial<TaskMemoryCaptureCursor>;
  const entries =
    typeof candidate.entries === "number" && Number.isFinite(candidate.entries) && Number.isInteger(candidate.entries) && candidate.entries >= 0
      ? candidate.entries
      : 0;
  const anchorKind =
    typeof candidate.anchorKind === "string" && (ANCHOR_KINDS as readonly string[]).includes(candidate.anchorKind)
      ? (candidate.anchorKind as "completion" | "failure")
      : null;
  return {
    entries,
    anchorKind,
    // A close claim is only honoured when the row states a boolean; anything else reads as "not
    // stored", which costs one re-offered close and never a silently unlosed session.
    sessionEnd: candidate.sessionEnd === true,
    at: typeof candidate.at === "string" ? candidate.at : "",
  };
}

/**
 * The ONE place two cursor observations are reconciled, so no caller compares positions by hand.
 *
 * The disagreement it settles is real: the completion seam passes its pre-clear in-scope `task`
 * object, which can carry a stale (or absent) cursor, while another seam re-reads the row. Taking
 * the higher `entries` is what makes that stale snapshot harmless — the invariant is that a
 * cursor is NEVER lowered, whatever any single read reported. On an exact tie the observation
 * carrying a confirmed anchor wins, because "an anchor is stored" is knowledge that suppresses a
 * duplicate terminal marker, and losing it would re-emit the anchor.
 */
export function mergeMemoryCaptureCursor(
  a: TaskMemoryCaptureCursor,
  b: TaskMemoryCaptureCursor,
): TaskMemoryCaptureCursor {
  if (a.entries !== b.entries) return a.entries > b.entries ? a : b;
  if (a.anchorKind !== b.anchorKind) return a.anchorKind !== null ? a : b;
  /*
  FNXC:StashSessionClose 2026-12-05-16:25 (RUFU-1361): same tie-break as the anchor, same reason.
  The close pass reads the in-scope task snapshot and the live row, and the snapshot it holds can
  predate the close write; losing the stored-close claim on a tie would re-offer a close Stash
  already accepted.
  */
  if (a.sessionEnd !== b.sessionEnd) return a.sessionEnd ? a : b;
  return a;
}

/**
 * The patch shape for `updateTask`'s `sourceMetadataPatch` — one key, so the merge at
 * `task-update.ts` leaves every other provenance key on the row untouched.
 */
export function memoryCaptureCursorPatch(
  cursor: TaskMemoryCaptureCursor,
): Record<string, TaskMemoryCaptureCursor> {
  return { [MEMORY_CAPTURE_CURSOR_METADATA_KEY]: cursor };
}
