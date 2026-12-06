/**
 * FNXC:MemoryCapture 2026-08-13-18:05:
 * RUFU-068 engine wiring for the Stash memory backend capture:
 *  1. Per-task memory capture (task_completion) restored on the executor's task-complete
 *     seam, mirroring the deterministic post-task reflection capture (FN-7528).
 *  2. Complete-CHAT-session memory capture: a duck-typed chat-store subscription that turns
 *     each live session's message stream into Stash memory events so the Stash
 *     `/sessions/<sessionId>` GUI shows the full conversation transcript rather than a
 *     task-completion shot.
 *
 * All capture is best-effort / fail-closed / non-blocking: a capture or secret-resolution
 * failure must never block or fail a chat or task completion. Captured content is written to
 * the memory backend only — never to run-audit (FN-7158 ids/counts/outcome rule).
 */
import type {
  AgentLogEntry,
  ChatMessage,
  ChatSession,
  MemoryBackendSettings,
  MemoryCaptureEvent,
  MemoryCaptureResult,
  StashSecretsReader,
  Task,
  TaskStore,
} from "@fusion/core";
import {
  agentLogRowCreditsTaskLane,
  captureMemory,
  resolveStashMemorySettings,
  STASH_SESSION_END_EVENT_TYPE,
} from "@fusion/core";
import { executorLog } from "../logger.js";
import {
  memoryCaptureCursorPatch,
  mergeMemoryCaptureCursor,
  readMemoryCaptureCursor,
  type TaskMemoryCaptureCursor,
} from "./memory-capture-cursor.js";

/*
FNXC:RUFU121StashSettingsInCore 2026-08-18-19:53:
RUFU-121 Step 3: the Stash settings/secret-resolution contract
(MemoryBackendSettings, StashSecretsReader, STASH_SECRET_KEY,
STASH_SECRET_SCOPE, resolveStashMemorySettings) moved VERBATIM into
@fusion/core (packages/core/src/memory/stash-settings.ts) so the dashboard
chat-delete sync route — which must not import @fusion/engine — can resolve
the SAME settings + secret contract as the engine capture chain. Re-exported
here for the existing engine import sites; no behavior change.
*/
export { STASH_SECRET_KEY, STASH_SECRET_SCOPE, resolveStashMemorySettings } from "@fusion/core";
export type { MemoryBackendSettings, StashSecretsReader } from "@fusion/core";

/*
FNXC:StashSessionCapture 2026-08-19-04:37:
(RUFU-122) Task-terminal transcript builder. On task terminalization (done +
failed/parked) the task's agent log (agent-log.jsonl, read via the public
TaskStore.getAgentLogs) is uploaded as an ordered transcript to the per-task
Stash session fusion-task-<taskId>, in front of the RUFU-068 terminal anchor
event (task_completion/task_failure). Mapping (operator-settled, do not
re-litigate): consecutive `text` streamed deltas are glued into ONE
`assistant_message` event (join with ""; created_at comes from the run's FIRST
entry); `tool` -> `tool_use` (content and tool_name are the tool name);
`tool_result` -> `tool_result`; `tool_error` -> `tool_error` with the content
prefixed "ERROR: " so the error marker is visible in stored events; `thinking`
is always skipped; `status` entries are skipped by default and only surface as
`status` events when the caller passes includeStatus=true
(executorSessionCaptureIncludeStatus, schema-only setting). Every event:
content truncated client-side to 4000 chars and created_at = the entry's ISO
timestamp. The builder is pure and deterministic — no I/O, no clock, no
settings reads.

FNXC:StashCaptureMetadata 2026-12-05-16:25 (RUFU-1361):
Events now carry NO per-event metadata. They used to carry
{ taskId, status, line, project, project_name } on every one of them, and the
Stash sink then added `task_id` (the same id, second spelling), a duplicate
`session_id`, and `project`/`project_name` again. Measured on the founder
Stash instance that is 4 914 770 stored rows over 971 784 distinct identities
(5,06x), with one session at 790 200 rows for 5 990 events; each stored copy
owns its own HNSW embedding, so an unread key is not free. Stash reads only
`cwd`, `client`, `source` and `keywords` out of metadata; project identity
lives on the session FOLDER (external_key `fusion-<projectId>` + top-level
`session_folder_id`) and task identity on the session id `fusion-task-<taskId>`.
`status` was also the field RUFU-122's review found unreadable (the engine never
writes "done" onto the row, so a status-derived one was wrong by construction).
The `line`/`status`/`project` builder parameters are gone with their keys — the
builder keeps only what it maps.
*/
export const TRANSCRIPT_CONTENT_MAX_CHARS = 4000;

export function buildTaskTranscriptEvents(entries: AgentLogEntry[]): MemoryCaptureEvent[] {
  return walkTaskTranscriptEvents(entries, false).map((step) => step.event);
}

/**
 * FNXC:MemoryCaptureCursor 2026-11-24-18:15 (RUFU-978):
 * One emitted event plus `coveredEnd`, the count of agent-log entries that event consumed
 * counted from the START of the array. This is the walk's only export-worthy shape because it
 * is what makes "send only what is past the cursor" loss-free: the durable cursor is defined
 * exclusively in terms of these values, so it can only ever land on an event boundary. For
 * three consecutive `text` entries glued into ONE event the only reachable values are 0 and 3,
 * never 1 or 2 — a run can be fully sent or fully un-sent, never half of each.
 *
 * `coveredEnd` is cumulative and monotonic, and it counts entries the walker SKIPPED too (a
 * `thinking` entry is consumed even though it is never uploaded), so a cursor sitting at
 * `coveredEnd` means "every entry before this index is accounted for", which is exactly the
 * claim the position makes. Entries the walker skips are therefore not lost by a cursor that
 * advances past them — they were never going to be uploadable.
 */
export type TaskTranscriptWalkStep = {
  event: MemoryCaptureEvent;
  coveredEnd: number;
};

/**
 * The single walker. Every emitted event carries the entry count it consumed, and the public
 * builder above is a projection over it (`walk.map(w => w.event)`), so there is exactly ONE
 * mapping rule in this file and the cursor cannot drift from it.
 *
 * FNXC:StashCaptureMetadata 2026-12-05-16:25 (RUFU-1361):
 * `created_at` is a dedup identity column on the Stash side
 * (`session_id + event_type + created_at + md5(content)`), so it stays the ENTRY's own timestamp
 * and is never a send-time. Restamping it would make every re-push a fresh identity and raise the
 * curator ceiling this card exists to lower. Events carry no `metadata`: see the FNXC block on
 * the module header.
 */
function walkTaskTranscriptEvents(
  entries: AgentLogEntry[],
  includeStatus: boolean,
): TaskTranscriptWalkStep[] {
  const steps: TaskTranscriptWalkStep[] = [];
  let i = 0;
  while (i < entries.length) {
    const entry = entries[i];
    /*
     * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
     * A heartbeat row is consumed exactly the way a `thinking` row already is: never uploaded, still counted.
     * That is the ONLY legal placement of this exclusion, because `coveredEnd` is an index into this full
     * array, so consuming-without-emitting leaves the cursor's meaning byte-identical — no re-upload (the
     * position still names the same index), no shrink, and no advance past an unconfirmed anchor. Filtering
     * the ARRAY before the walk would renumber every index the durable cursor is written in, which is
     * RUFU-978's duplicate-upload bug rebuilt from the other side, and is why the exclusion is in the walk
     * source and not in the request that fetched these rows.
     *
     * The same predicate also bounds the text-run glue below: without it a heartbeat's `text` deltas would be
     * absorbed into an executor run and uploaded as that lane's assistant message.
     */
    if (!agentLogRowCreditsTaskLane(entry)) {
      i += 1;
      continue;
    }
    if (entry.type === "text") {
      // Glue the run of consecutive text deltas into a single assistant message;
      // the event inherits the run's first entry timestamp.
      let j = i;
      let joined = "";
      while (j < entries.length && entries[j].type === "text" && agentLogRowCreditsTaskLane(entries[j])) {
        joined += entries[j].text ?? "";
        j += 1;
      }
      steps.push({
        event: {
          event_type: "assistant_message",
          content: joined.slice(0, TRANSCRIPT_CONTENT_MAX_CHARS),
          created_at: entry.timestamp,
        },
        coveredEnd: j,
      });
      i = j;
    } else if (entry.type === "tool") {
      const toolName = (entry.text ?? "").slice(0, TRANSCRIPT_CONTENT_MAX_CHARS);
      steps.push({
        event: {
          event_type: "tool_use",
          content: toolName,
          tool_name: toolName,
          created_at: entry.timestamp,
        },
        coveredEnd: i + 1,
      });
      i += 1;
    } else if (entry.type === "tool_result") {
      steps.push({
        event: {
          event_type: "tool_result",
          content: (entry.text ?? "").slice(0, TRANSCRIPT_CONTENT_MAX_CHARS),
          created_at: entry.timestamp,
        },
        coveredEnd: i + 1,
      });
      i += 1;
    } else if (entry.type === "tool_error") {
      steps.push({
        event: {
          event_type: "tool_error",
          content: `ERROR: ${entry.text ?? ""}`.slice(0, TRANSCRIPT_CONTENT_MAX_CHARS),
          created_at: entry.timestamp,
        },
        coveredEnd: i + 1,
      });
      i += 1;
    } else if (entry.type === "status" && includeStatus) {
      steps.push({
        event: {
          event_type: "status",
          content: (entry.text ?? "").slice(0, TRANSCRIPT_CONTENT_MAX_CHARS),
          created_at: entry.timestamp,
        },
        coveredEnd: i + 1,
      });
      i += 1;
    } else {
      /*
       * `thinking` (and any unrecognized type): never uploaded, but still CONSUMED — the
       * next emitted event's coveredEnd counts it, so a cursor may advance past it.
       * A heartbeat row reaching here is impossible (the walk-source guard above consumes it first);
       * the branch keeps its original meaning and nothing else about the walk changes.
       */
      i += 1;
    }
  }
  return steps;
}

/**
 * FNXC:MemoryCapture 2026-08-13-18:05:
 * Per-task memory capture (task_completion). Completion-gated: runs at most once per task
 * (`capturedMemoryTaskIds`), only when a genuine task record exists, and is best-effort —
 * failures are logged and never block or fail task completion.
 *
 * FNXC:StashSessionCapture 2026-08-19-04:37:
 * (RUFU-122) The capture now uploads the full agent-log transcript (most recent
 * executorSessionCaptureMaxEvents entries, default 20000, capped with a warn
 * log) IN FRONT OF the terminal anchor event in a single captureMemory call:
 * session fusion-task-<taskId>, content = task.title. The anchor kind is passed by the
 * SEAM, not inferred from task.status: completion seam -> task_completion,
 * terminal-failure seam -> task_failure (see the TaskCaptureAnchorKind note
 * below). The
 * executorSessionCaptureEnabled setting (default true) gates ONLY the
 * transcript — when off, only the anchor is captured. A missing or pruned
 * agent-log.jsonl degrades to a warn log with an anchor-only capture — never
 * a throw. The captureMemory meta keeps the RUFU-121 folder identity
 * (projectId/projectName forwarded only when explicitly present, so the
 * session folder resolves by external_key exactly as before).
 *
 * FNXC:StashCaptureMetadata 2026-12-05-16:25 (RUFU-1361): the per-event project identity this
 * function used to compute (`project` via getWorkflowSettingsProjectId, `project_name` via
 * deps.projectIdentity with a basename(rootDir) fallback) is gone: those two keys went onto every
 * transcript event AND every anchor while the session folder already stated the project. Project
 * identity stays exactly where the folder resolution reads it — the capture meta below — and the
 * two store reads that fed the dead keys are no longer performed.
 */
export type TaskMemoryCaptureDeps = {
  store: TaskStore;
  capturedMemoryTaskIds: Set<string>;
  rootDir: string;
  /**
   * FNXC:RUFU121TaskCaptureIdentity 2026-08-18-19:53:
   * RUFU-121 Step 4: optional explicit project identity for task captures.
   * When absent (the default at the signalTaskComplete seam), projectId is
   * derived from the store itself via TaskStore.getProjectId().
   */
  projectIdentity?: RuntimeProjectIdentity;
};

/*
FNXC:StashSessionCapture 2026-08-19-06:24:
(RUFU-122 review fix) The terminal anchor's event type is decided by the
SEAM that fires the capture, never by task.status: the engine never writes
status "done" onto the task row (completion is column-based — the row stays
null/unset until the merge lane), so a status-derived anchor classified every
COMPLETED task as task_failure with status "unknown" metadata, inverting the
RUFU-068 anchor contract and polluting fn_memory_search recall. The completion
seam (signalTaskComplete — the task's work handed off to review) always means
task_completion / status "done"; the terminal-failure seam (runImplementation
post-loop finally, which only fires on a freshly-read status "failed") means
task_failure / the fresh failed status. Callers pass the kind explicitly.
*/
export type TaskCaptureAnchorKind = "completion" | "failure";

/*
FNXC:StashSessionClose 2026-12-05-16:25 (RUFU-1361):
Deps for the close seam. Deliberately NOT `TaskMemoryCaptureDeps`: the close has no
`capturedMemoryTaskIds` gate to consult, and reusing that Set would be wrong twice over. The Set
exists because the completion seam and the terminal-failure seam can fire for one task in the same
tick; a close has no rival seam — its concurrency guard is the graph run's own claim (a task has
one live graph run), and its idempotence guard is durable (`cursor.sessionEnd`), which is the only
kind that survives the restart where a duplicate close would otherwise be minted.
*/
export type TaskMemorySessionCloseDeps = Pick<TaskMemoryCaptureDeps, "store" | "rootDir">;

/** What one capture pass was asked to deliver. Built by the two entry points below, nowhere else. */
type TaskCaptureDirective = {
  /** Terminal anchor to offer, or null when this pass carries no anchor at all. */
  anchorKind: TaskCaptureAnchorKind | null;
  /** Append the Stash close event after everything else. */
  closing: boolean;
  /** Process-local in-flight gate, forwarded only by the seams that share one. */
  claimed?: Set<string>;
};

/**
 * The one capture body: transcript tail + optional terminal anchor + optional Stash close, in a
 * single `captureMemory` call, over one durable cursor. Both public entry points below are thin
 * directives over this function so the settings gates, the cursor rules and the position write
 * cannot drift between the transcript pass and the close pass.
 */
async function runTaskCapture(
  deps: Pick<TaskMemoryCaptureDeps, "store" | "rootDir" | "projectIdentity">,
  task: Task,
  directive: TaskCaptureDirective,
): Promise<void> {
  const { store, rootDir } = deps;
  const { anchorKind, closing } = directive;
  if (!task || !task.id) return;
  const taskTitle = task.title ?? "";

  /*
  FNXC:MemoryCaptureCursor 2026-11-24-18:15 (RUFU-978):
  This synchronous Set gate stays exactly where it is and it is NOT a content dedupe: it is the
  concurrency guard for the window a durable read cannot cover, because the cursor read is itself
  an await. The completion seam and the terminal-failure seam can both fire for one task inside
  the same tick, and only a check that runs BEFORE the first await stops both from attempting the
  upload. The durable cursor is the separate position record that survives the process. One guard
  each — the Set answers "is a capture already in flight here", the cursor answers "what has the
  backend confirmed storing" — and the `executor_captured_memory_tasks` retention census keeps
  that meaning.

  FNXC:StashSessionClose 2026-12-05-16:25 (RUFU-1361): the gate is `claimed`-conditional, not
  unconditional, because the completion seam ALWAYS fills this Set for the task it captures. A
  close that consulted it would be refused on every healthy run — the transcript pass it is meant
  to follow always ran first.
  */
  if (directive.claimed) {
    if (directive.claimed.has(task.id)) return;
    directive.claimed.add(task.id);
  }

  try {
    const settings = await store.getSettings();
    if (settings.memoryEnabled === false) return;
    const resolved = await resolveStashMemorySettings(store, settings);
    if ((resolved?.memoryBackendType as string | undefined) !== "stash") return;

    /*
    FNXC:RUFU121TaskCaptureIdentity 2026-08-18-19:53:
    RUFU-121 Step 4: task captures carry the store's projectId so the Stash
    backend stamps the per-project session folder (stable external_key
    fusion-<projectId>). The project name is forwarded only when the caller
    explicitly provides one — the folder resolves by external_key without a
    name. Mock/test stores may lack getProjectId: the optional call degrades
    to null (no identity, no folder) instead of throwing.

    FNXC:StashCaptureMetadata 2026-12-05-16:25 (RUFU-1361): this is now the ONLY
    project identity a capture carries, and it is the one that does real work —
    folder classification. It stays out of event metadata.
    */
    const projectId = deps.projectIdentity?.projectId ?? store.getProjectId?.() ?? null;
    const projectName = deps.projectIdentity?.projectName ?? null;

    // Transcript gates (operator-fixed setting names). The enabled flag
    // defaults ON; the max keeps the MOST RECENT N transcript events (tail),
    // never truncating an event mid-stream — the full log stays on disk.
    const sessionCaptureEnabled = settings.executorSessionCaptureEnabled !== false;
    const includeStatus = settings.executorSessionCaptureIncludeStatus === true;
    const rawMaxEvents = settings.executorSessionCaptureMaxEvents;
    const maxEvents =
      typeof rawMaxEvents === "number" && Number.isFinite(rawMaxEvents) && rawMaxEvents > 0
        ? Math.floor(rawMaxEvents)
        : 20_000;

    /*
    FNXC:MemoryCaptureCursor 2026-11-24-18:15 (RUFU-978):
    The durable position, read only now that every pre-existing gate has passed — a capture that
    returns before this point (memory disabled, non-Stash backend) must not touch the row at all.

    Two sources are merged, never one: the in-scope `task` object and the live row. That is not
    belt-and-braces, it is the two seams disagreeing by construction — the completion seam passes
    its own pre-clear object (`signalTaskComplete` fires after the row was cleared but hands over
    the earlier snapshot), while the failure and graph-failure seams re-read the row. Taking the
    HIGHER position is what makes a stale snapshot harmless; the cursor is never lowered below
    what either source reported, whatever else happens in this function.

    The live read is optional and independently guarded: an absent or throwing `getTask` degrades
    to the in-scope value rather than losing the capture, because every existing capture mock in
    the suite is a three-method store and a cursor that could not be read must cost at worst one
    re-upload, never the transcript.
    */
    let liveSourceMetadata: Record<string, unknown> | undefined;
    try {
      const liveRow = await store.getTask?.(task.id);
      liveSourceMetadata = liveRow?.sourceMetadata;
    } catch {
      liveSourceMetadata = undefined;
    }
    const position = mergeMemoryCaptureCursor(
      readMemoryCaptureCursor(task.sourceMetadata),
      readMemoryCaptureCursor(liveSourceMetadata),
    );

    let selected: TaskTranscriptWalkStep[] = [];
    if (sessionCaptureEnabled) {
      // Public reader only (TaskStore.getAgentLogs); minimal mock stores may
      // lack the seam — degrade to an empty transcript (anchor-only capture).
      const entries = (await store.getAgentLogs?.(task.id)) ?? [];
      if (entries.length === 0) {
        executorLog.warn(
          `${task.id}: agent-log.jsonl missing or pruned; transcript capture no-op (anchor still fires)`,
        );
      } else {
        const walk = walkTaskTranscriptEvents(entries, includeStatus);
        // Everything past the recorded position, and nothing at or before it. Because the filter
        // is on `coveredEnd` (an event boundary), a glued `text` run is either wholly sent or
        // wholly withheld — there is no partial-run shape reachable from a cursor.
        selected = walk.filter((step) => step.coveredEnd > position.entries);
        if (selected.length === 0 && position.entries > entries.length) {
          // `pruneAgentLogFiles` rewrites agent-log.jsonl, so the array is append-mostly but NOT
          // monotonic in length and entry indices are not a durable identity. A position past the
          // end of the current log therefore means "retention removed lines I already uploaded",
          // not "I have new work": send nothing and leave the position exactly where it stands.
          // Rewinding to the shorter log would re-upload the surviving tail from line 1, which is
          // the duplicate this card exists to remove.
          executorLog.warn(
            `${task.id}: agent log has ${entries.length} entries, below the recorded capture position ${position.entries} (log pruned); position kept, nothing new to upload`,
          );
        }
        if (selected.length > maxEvents) {
          // The documented tail cap, applied to the ALREADY-past-the-cursor window. The dropped
          // prefix still counts as covered — the full log stays on disk and the cap is an
          // operator-chosen bound — so the position advances past it rather than re-offering it.
          executorLog.warn(
            `${task.id}: transcript has ${selected.length} events, exceeds executorSessionCaptureMaxEvents=${maxEvents}; keeping the most recent ${maxEvents} (full log remains on disk)`,
          );
          selected = selected.slice(-maxEvents);
        }
      }
    }

    /*
    FNXC:MemoryCaptureCursor 2026-11-24-18:15 (RUFU-978) anchor rule, the whole branch table:
    - a confirmed anchor is already stored AND nothing lies past the position -> send NOTHING AT
      ALL, not even a repeat anchor. This is the AC1 restart guard: the re-fired capture after a
      process restart is the exact case that used to duplicate the entire session.
    - otherwise send [...selected, anchor] exactly as before, i.e. the anchor is appended when
      there is new transcript content, when NO anchor was ever confirmed stored (the terminal
      marker must not be silently lost), or when the log is empty/pruned (today's anchor-only
      path). The anchor kind stays the SEAM's identity, never a task.status read.

    FNXC:StashSessionClose 2026-12-05-16:25 (RUFU-1361): the close pass has its own nothing-to-do
    test and it is keyed on the CLOSE, not the anchor — a card whose transcript is fully uploaded
    and whose `task_completion` anchor is confirmed stored is exactly the normal state at graph
    completion, and that pass still owes Stash one `session_end`. It is spent once: the durable
    `sessionEnd` flag is what makes the second close impossible rather than unlikely.
    */
    if (closing) {
      if (position.sessionEnd && selected.length === 0) {
        executorLog.debug(
          `${task.id}: session already closed at position ${position.entries}; nothing new to upload`,
        );
        return;
      }
    } else if (position.anchorKind !== null && selected.length === 0) {
      executorLog.debug(
        `${task.id}: memory capture already confirmed at position ${position.entries} with a ${position.anchorKind} anchor; nothing new to upload`,
      );
      return;
    }

    /*
    FNXC:StashSessionCapture 2026-08-19-04:37:
    (RUFU-122) The terminal anchor sits LAST among the transcript events: task_completion from the
    completion seam, task_failure from the terminal-failure seam (anchorKind — never derived from
    task.status, which is never "done" on the completion seam; see the TaskCaptureAnchorKind
    note), content = task.title. The server stamps created_at; the legacy client timestamp field is
    dropped.

    FNXC:StashCaptureMetadata 2026-12-05-16:25 (RUFU-1361): the anchor carries no metadata any
    more. It used to repeat { taskId, status, project, project_name } — the task id a second time
    beside the session id, a status this seam's own FNXC has always declared unreliable, and the
    project the session folder already states.

    FNXC:StashSessionClose 2026-12-05-16:25 (RUFU-1361): the close pass offers NO anchor. An
    earlier transcript pass that could not store one stays without one: `task_completion` is a
    Fusion-side marker Stash does not read (that is precisely AC3's finding), and this pass is
    authorised to write the one event Stash DOES read. Its `created_at` is left unset for the same
    reason the anchor's is — there is no original event time to preserve, only the moment the
    session was closed — and Stash stamps it on receipt.
    */
    const offerAnchor = anchorKind !== null;
    const events: MemoryCaptureEvent[] = selected.map((step) => step.event);
    if (offerAnchor) {
      events.push({
        event_type: anchorKind === "failure" ? "task_failure" : "task_completion",
        content: taskTitle,
      });
    }
    if (closing) {
      events.push({
        event_type: STASH_SESSION_END_EVENT_TYPE,
        // Content is the third of Stash's four identity columns, so it is a deterministic
        // sentence naming the session it closes — never a timestamp, a status, or task prose.
        content: `session_end: fusion-task-${task.id}`,
      });
    }

    const result = await captureMemory(
      rootDir,
      resolved,
      `fusion-task-${task.id}`,
      events,
      {
        taskId: task.id,
        projectRoot: rootDir,
        ...(projectId ? { projectId } : {}),
        ...(projectName ? { projectName } : {}),
      },
    );

    /*
    FNXC:MemoryCaptureCursor 2026-11-24-18:15 (RUFU-978):
    Advance the position ONLY over content the backend confirmed, and only here — the last
    statement that can still change it. Two rules carry the whole risk of this card:

    - `ok === true` means every chunk stored, so the position may sit at the last SENT event's
      coveredEnd and the anchor is confirmed. `ok === false` from the Stash sink means a LEADING
      prefix of STASH_EVENT_BATCH_CHUNK_SIZE chunks landed and the loop stopped (memory-backend-
      stash.ts), so `inserted` credits transcript events from the front only. It is capped at
      `selected.length - 1` because the anchor is the final event of the final chunk: an
      `inserted` that reached it would have had to store everything, which `ok:false` denies.
      A non-integer, negative or absent `inserted` credits nothing at all, and the anchor is never
      recorded on a failed upload.
    - The accepted residual, stated honestly: a mid-failure retry may re-send an already-stored
      prefix, because `inserted` counts rows the backend accepted, not the events it had never
      seen (a server-side dedupe lands in `deduped`, not `inserted`). Losing the tail is the worse
      failure and re-send is today's only behavior, so this card keeps the re-send rather than
      inventing a second dedupe to hide it.

    The write is best-effort and last: an upload that already happened must not be reported as a
    failure because its position could not be persisted, and a rejected write costs only the
    position (the next capture re-sends, which is today's behavior, not a regression).
    */
    let nextEntries = position.entries;
    let nextAnchorKind = position.anchorKind;
    let nextSessionEnd = position.sessionEnd;
    if (result.ok) {
      if (selected.length > 0) nextEntries = selected[selected.length - 1]!.coveredEnd;
      if (offerAnchor) nextAnchorKind = anchorKind;
      if (closing) nextSessionEnd = true;
    } else {
      executorLog.warn(
        `${task.id}: task memory capture incomplete (ok=false, inserted=${result.inserted}, non-blocking)`,
      );
      const rawInserted = result.inserted;
      const credited =
        typeof rawInserted === "number" && Number.isInteger(rawInserted) && rawInserted >= 0
          ? Math.min(rawInserted, selected.length - 1)
          : 0;
      if (credited > 0) nextEntries = selected[credited - 1]!.coveredEnd;
    }

    const nextCursor: TaskMemoryCaptureCursor = {
      // Belt-and-braces on the rule above: no branch of this function may lower the position.
      entries: Math.max(nextEntries, position.entries),
      anchorKind: nextAnchorKind,
      sessionEnd: nextSessionEnd,
      at: new Date().toISOString(),
    };
    if (
      nextCursor.entries !== position.entries
      || nextCursor.anchorKind !== position.anchorKind
      || nextCursor.sessionEnd !== position.sessionEnd
    ) {
      try {
        await store.updateTask?.(task.id, { sourceMetadataPatch: memoryCaptureCursorPatch(nextCursor) });
      } catch (error) {
        executorLog.warn(
          `${task.id}: memory-capture cursor write failed (best-effort, upload already completed): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } catch (error) {
    executorLog.warn(
      `${task.id}: task memory capture failed (best-effort, non-blocking): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Per-task transcript + terminal-anchor capture. See {@link runTaskCapture} for the body and the
 * module header for the mapping contract.
 */
export async function triggerTaskMemoryCapture(
  deps: TaskMemoryCaptureDeps,
  task: Task,
  anchorKind: TaskCaptureAnchorKind = "completion",
): Promise<void> {
  return runTaskCapture(deps, task, {
    anchorKind,
    closing: false,
    claimed: deps.capturedMemoryTaskIds,
  });
}

/*
FNXC:StashSessionClose 2026-12-05-16:25 (RUFU-1361):
The close of a task's Stash session, and the ONLY thing that closes one.

Why a close is needed at all: Stash closes a session when it receives an event of
`session_service.CLOSE_EVENT_TYPE`, and Fusion never sent one — it sent `task_completion` and
`task_failure`, neither of which Stash reads as a close. Measured on the founder instance: 732 of
732 `fusion-task-*` sessions open, every one of them a card that finished weeks earlier. An open
session is not a cosmetic badge; it is a session the curator keeps reconsidering.

Why it may not be forced any other way: Stash migration `0269` refuses a forced close for
`fusion-task-*` on purpose, so a status write, a delete-and-recreate, or a server-side sweep would
all be refused or would destroy the transcript. The close is a statement the producer has to make.

Why this is the seam: `executeWorkflowGraph`'s `disposition === "completed"` branch is the point
where THIS card's own workflow — execute, review gates, merge node included, all of it — finished.
The completion anchor is NOT that point: `signalTaskComplete` fires when the execute node hands the
card to review, and remediation waves keep appending to the same agent log after it, so closing
there would close a session whose transcript was still growing. The failed dispositions stay open
by design: a parked card can be re-dispatched, and its work is not over.

The pass carries the transcript tail the completion seam could not have known about (review
sessions ran since), and nothing else. Once `cursor.sessionEnd` is set no later pass emits another
close, so a re-entry that completes twice for one card costs nothing.
*/
export async function triggerTaskMemorySessionClose(
  deps: TaskMemorySessionCloseDeps,
  task: Task,
): Promise<void> {
  return runTaskCapture(deps, task, { anchorKind: null, closing: true });
}

/**
 * FNXC:MemoryCapture 2026-08-13-18:05:
 * Event-type mapping for a single chat message onto the Stash memory event shape. The Stash
 * backend enforces a top-level `agent_name` (default "fusion") and `session_id` per event
 * (FYNC:StashEventShape — missing fields → 422); content size/truncation is handled by the
 * captured `content` field. agent/tool identities are read from message.metadata when present.
 *
 * FNXC:RUFU146CreatedAt 2026-08-21-13:35:
 * RUFU-146 review (PRRT_kwDOSA-8Y86a7RaB): the mapper MUST emit `created_at`
 * from the message's own `createdAt` — Stash stores `created_at` and silently
 * ignores a `timestamp` field, so the previous shape made every buffered
 * upload fall back to the server's receive wall-clock (message ordering lost).
 * `createdAt` is optional on the input so legacy/test call sites keep working;
 * the fallback (now) only fires for those. The object is a valid
 * MemoryCaptureEvent by construction — the `as unknown as` double cast that
 * hid the field mismatch is gone.
 */
export function chatMessageToMemoryCaptureEvent(
  message: Pick<ChatMessage, "role" | "content" | "metadata"> & { createdAt?: string },
): MemoryCaptureEvent {
  const metadata: Record<string, unknown> = message.metadata ?? {};
  const agentName = typeof metadata.agent_name === "string"
    ? metadata.agent_name
    : typeof metadata.agentName === "string"
      ? metadata.agentName
      : "fusion";
  const toolName = typeof metadata.tool_name === "string"
    ? metadata.tool_name
    : typeof metadata.toolName === "string"
      ? metadata.toolName
      : undefined;

  const event: MemoryCaptureEvent = {
    event_type: message.role === "user" ? "user_message" : message.role === "assistant" ? "assistant_message" : "tool_use",
    agent_name: agentName,
    // The Stash server's storage field is `created_at` (RFC3339). Preserve the
    // message's creation time so buffered/catch-up uploads keep their order.
    created_at: message.createdAt ?? new Date().toISOString(),
    content: message.content ?? "",
  };
  if (message.role === "system" && toolName) event.tool_name = toolName;

  return event;
}

/**
 * Duck-typed chat event emitter (ChatStore conforms via Node EventEmitter). Only the
 * `on`/`off` surface is required so tests can substitute a fake emitter.
 */
export interface ChatEventEmitter {
  on(event: string, handler: (...args: unknown[]) => void): unknown;
  off(event: string, handler: (...args: unknown[]) => void): unknown;
}

/**
 * FNXC:RUFU121RuntimeProjectIdentity 2026-08-18-19:53:
 * RUFU-121 Step 4: the runtime-level project identity used as the fallback for
 * chat capture when a session carries no projectId of its own. Resolved ONCE
 * per runtime start (cached on the runtime; null on failure — never blocks
 * runtime start).
 */
export type RuntimeProjectIdentity = {
  projectId?: string | null;
  projectName?: string | null;
};

/**
 * Injectable capture sink used by {@link ChatSessionMemoryCapture}. The sink performs the
 * actual backend write (in production via `captureMemory` with stash secret resolution) so the
 * service itself stays deterministic and unit-testable without network/secret machinery.
 *
 * FNXC:RUFU121SinkIdentity 2026-08-18-19:53:
 * RUFU-121 Step 4: the sink receives the effective project identity per flush —
 * per-session context (from chat:session:updated) with the runtime identity as
 * fallback — so captureMemory can attribute events to the per-project Stash
 * session folder (external_key fusion-<projectId>). All identity params are
 * optional: a missing identity degrades to the legacy identity-less capture.
 */
export type ChatMemoryCaptureSink = (params: {
  sessionId: string;
  events: MemoryCaptureEvent[];
  rootDir: string;
  projectId?: string | null;
  projectName?: string | null;
  chatTitle?: string | null;
}) => Promise<MemoryCaptureResult>;

/**
 * A chat message plus its originating session id, as buffered by the capture service.
 * The id is used for per-session dedup so a message is never appended twice.
 */
interface BufferedChatMessage {
  id: string;
  sessionId: string;
  event: MemoryCaptureEvent;
}

/**
 * The chat-store events this service subscribes to.
 */
export const CHAT_MESSAGE_ADDED = "chat:message:added";
export const CHAT_SESSION_UPDATED = "chat:session:updated";

/**
 * Session statuses that signal "conversation close". ChatSessions transition to `archived`
 * when a conversation ends, so the final flush runs there.
 */
export const FINAL_CHAT_SESSION_STATUSES: ReadonlySet<string> = new Set(["archived"]);

/**
 * FNXC:MemoryCapture 2026-08-13-18:05:
 * Complete-CHAT-session memory capture service. It subscribes to a duck-typed chat-store event
 * emitter and, for each live message:
 *   - maps the message to a Stash memory event (progressive append-per-partes), and
 *   - buffers it so a final flock at conversation close (session `archived`) flushes anything
 *     not yet appended.
 *
 * Memory stores only messages for enabled / captured backends: the sink is a no-op when memory
 * is disabled or the backend lacks the capture seam. Buffering is per-session and dedup-safe by
 * message id, so a final flush never re-emits an already-appended message. All sink failures are
 * swallowed (best-effort), leaving the message buffered for a later retry — nothing ever throws
 * out of this service.
 */
export class ChatSessionMemoryCapture {
  /** Append-only per-session message log (never mutated after append). */
  private readonly buffers = new Map<string, BufferedChatMessage[]>();
  /** Confirmed-sent watermark per session (number of leading buffered messages already in the sink). */
  private readonly sentCounts = new Map<string, number>();
  /** Monotonic count of distinct messages confirmed sent for a session (survives buffer drain). */
  private readonly dispatchedTotals = new Map<string, number>();
  /**
   * Message ids confirmed-delivered per session, persistent across buffer drains. This is what
   * guarantees a re-emitted message id (e.g. the store re-firing a delivered event after the
   * buffer was already cleared) is never captured twice, while a sink failure keeps the id OUT
   * of this set so the final flush can safely retry it.
   */
  private readonly deliveredIds = new Map<string, Set<string>>();
  /** Per-session async serialization chain so progressive flushes never overlap. */
  private readonly flushQueues = new Map<string, Promise<unknown>>();
  /**
   * FNXC:RUFU121SessionIdentity 2026-08-18-19:53:
   * RUFU-121 Step 4: per-session project identity { projectId, title } cached from
   * chat:session:updated (emitted at session creation and on updates). ChatMessage
   * carries neither projectId nor a session title, so this cache is the ONLY
   * message-path source of a session's identity. Refreshed on every update so a
   * later flush always reads the freshest value.
   */
  private readonly sessionContexts = new Map<string, { projectId: string | null; title: string | null }>();
  private readonly handlers = new Map<string, Array<(...args: any[]) => void>>();
  private detachFn: (() => void) | null = null;

  constructor(
    private readonly opts: {
      sink: ChatMemoryCaptureSink;
      rootDir: string;
      /** Emit each message to the sink immediately on arrival (progressive). Default true. */
      emitOnAdd?: boolean;
      finalStatuses?: ReadonlySet<string>;
      /**
       * FNXC:RUFU121SessionIdentity 2026-08-18-19:53:
       * RUFU-121 Step 4: runtime-level project identity — the fallback for
       * sessions whose chat:session:updated event carries no projectId.
       */
      projectIdentity?: RuntimeProjectIdentity;
    },
  ) {}

  /** Subscribe to a chat-store emitter. Returns a stable detach function. Idempotent. */
  attach(emitter: ChatEventEmitter): () => void {
    if (this.detachFn) return this.detachFn;

    const onMessage = (message: ChatMessage) => {
      void this.handleMessageAdded(message);
    };
    const onSessionUpdated = (session: ChatSession) => {
      void this.handleSessionUpdated(session);
    };
    this.handlers.set(CHAT_MESSAGE_ADDED, [onMessage as (...args: any[]) => void]);
    this.handlers.set(CHAT_SESSION_UPDATED, [onSessionUpdated as (...args: any[]) => void]);

    emitter.on(CHAT_MESSAGE_ADDED, onMessage as (...args: unknown[]) => void);
    emitter.on(CHAT_SESSION_UPDATED, onSessionUpdated as (...args: unknown[]) => void);

    this.detachFn = () => this.detach(emitter);
    return this.detachFn;
  }

  /** Remove subscriptions. Best-effort; safe to call multiple times. */
  detach(emitter: ChatEventEmitter): void {
    if (!this.detachFn) return;
    for (const [event, handlers] of this.handlers) {
      for (const handler of handlers) emitter.off(event, handler as (...args: unknown[]) => void);
    }
    this.handlers.clear();
    this.detachFn = null;
  }

  /** Handle a message added to a session: map → append to the per-session log → (progressive) flush. */
  async handleMessageAdded(message: ChatMessage): Promise<void> {
    if (!message || !message.id || !message.sessionId) return;
    // Skip a message already confirmed-delivered for this session (idempotent across re-emits).
    if (this.deliveredIds.get(message.sessionId)?.has(message.id)) return;

    let buffered = this.buffers.get(message.sessionId);
    if (!buffered) {
      buffered = [];
      this.buffers.set(message.sessionId, buffered);
    }
    // Dedup within the pending buffer by message id (a duplicate append while a flush is in
    // flight must not double-buffer the same message).
    if (buffered.some((b) => b.id === message.id)) return;
    buffered.push({ id: message.id, sessionId: message.sessionId, event: chatMessageToMemoryCaptureEvent(message) });

    if (this.opts.emitOnAdd !== false) {
      await this.flushSession(message.sessionId);
    }
  }

  /**
   * Handle a session update. Caches the session's project identity on EVERY
   * chat:session:updated, and when the session transitions to a final status,
   * flushes any remaining not-yet-sent messages — the idempotent
   * conversation-close flush.
   *
   * FNXC:RUFU121SessionIdentity 2026-08-18-19:53:
   * RUFU-121 Step 4: the identity cache is written BEFORE the final-status
   * early return so the conversation-close flush (and any progressive flush
   * after creation) sees the session's projectId/title even when the updated
   * event that carries them is itself the final-status event.
   */
  async handleSessionUpdated(session: ChatSession): Promise<void> {
    if (!session || !session.id) return;
    this.sessionContexts.set(session.id, {
      projectId: session.projectId ?? null,
      title: session.title ?? null,
    });
    const finalStatuses = this.opts.finalStatuses ?? FINAL_CHAT_SESSION_STATUSES;
    if (!finalStatuses.has(session.status)) return;
    await this.flushSession(session.id);
  }

  /** Number of still-pending (buffered, not-yet-sent) messages for a session. */
  pendingCount(sessionId: string): number {
    const buffered = this.buffers.get(sessionId);
    if (!buffered) return 0;
    return buffered.length - (this.sentCounts.get(sessionId) ?? 0);
  }

  /** Number of distinct messages already confirmed sent to the sink for a session. */
  dispatchedCount(sessionId: string): number {
    return this.dispatchedTotals.get(sessionId) ?? 0;
  }

  /**
   * Enqueue a flush for the session. Flushes are serialized per session (FIFO) so a progressive
   * append never races another in-flight flush: each drain reads a fresh watermark and sends only
   * the not-yet-sent tail. Never rejects — a failed sink leaves the tail buffered for retry.
   */
  flushSession(sessionId: string): Promise<MemoryCaptureResult | null> {
    const prev = this.flushQueues.get(sessionId) ?? Promise.resolve();
    const next = prev
      .then(() => this.drain(sessionId))
      .catch(() => null);
    this.flushQueues.set(sessionId, next.then(() => undefined, () => undefined));
    return next;
  }

  private async drain(sessionId: string): Promise<MemoryCaptureResult | null> {
    const buffered = this.buffers.get(sessionId);
    if (!buffered) return null;
    const sent = this.sentCounts.get(sessionId) ?? 0;
    if (buffered.length <= sent) {
      if (buffered.length === sent) {
        // Fully drained: drop the buffer AND reset the watermark so a future re-appended
        // sequence for this session starts fresh (dedup-safe, no stale watermark).
        this.buffers.delete(sessionId);
        this.sentCounts.delete(sessionId);
      }
      return null;
    }
    const events = buffered.slice(sent).map((b) => b.event);
    /*
    FNXC:RUFU121SessionIdentity 2026-08-18-19:53:
    RUFU-121 Step 4: effective project identity for this flush — the per-session
    context (cached from chat:session:updated) wins, the runtime identity is the
    fallback for sessions with no projectId of their own. projectName travels
    ONLY when it belongs to the effective project id: a cross-project session
    (ctx.projectId != runtime.projectId) must never be stamped with the runtime
    project's name — its Stash folder still resolves by the stable external_key
    fusion-<projectId>. A message before any session:updated event simply gets
    the runtime fallback (or nothing) and never throws.
    */
    const ctx = this.sessionContexts.get(sessionId);
    const effectiveProjectId = ctx?.projectId ?? this.opts.projectIdentity?.projectId ?? null;
    const runtimeIdentity = this.opts.projectIdentity;
    const effectiveProjectName =
      runtimeIdentity?.projectId != null &&
      runtimeIdentity.projectName != null &&
      runtimeIdentity.projectId === effectiveProjectId
        ? runtimeIdentity.projectName
        : undefined;
    const chatTitle = ctx?.title ?? undefined;
    let result: MemoryCaptureResult | null = null;
    try {
      result = await this.opts.sink({
        sessionId,
        events,
        rootDir: this.opts.rootDir,
        projectId: effectiveProjectId,
        projectName: effectiveProjectName,
        chatTitle,
      });
    } catch (error) {
      executorLog.warn(
        `chat memory capture flush failed for session ${sessionId} (best-effort, non-blocking): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (result?.ok) {
      // Advance the watermark by exactly the events this drain sent — never re-advance over
      // messages appended while this drain was in flight.
      const newSent = sent + events.length;
      this.sentCounts.set(sessionId, newSent);
      this.dispatchedTotals.set(sessionId, (this.dispatchedTotals.get(sessionId) ?? 0) + events.length);
      let delivered = this.deliveredIds.get(sessionId);
      if (!delivered) {
        delivered = new Set<string>();
        this.deliveredIds.set(sessionId, delivered);
      }
      for (const entry of buffered.slice(sent)) delivered.add(entry.id);
      if (buffered.length === newSent) {
        this.buffers.delete(sessionId);
        this.sentCounts.delete(sessionId);
      }
    }
    return result;
  }
}

export interface ChatMemorySettingsReader extends StashSecretsReader {
  getSettings(): Promise<MemoryBackendSettings>;
}

/**
 * FNXC:MemoryCapture 2026-08-13-18:05:
 * Production capture sink: resolves memory settings + the stash secret (if backend is stash)
 * per flush and writes via the core `captureMemory` helper, which is itself fail-closed
 * (`{ok:false}` on any failure / disabled memory / non-capture backend). session_id is the
 * ChatSession id, so the Stash `/sessions/<sessionId>` screen shows the whole transcript.
 *
 * FNXC:RUFU121StashSinkIdentity 2026-08-18-19:53:
 * RUFU-121 Step 4: the optional `projectIdentity` argument is the runtime-level identity
 * fallback for direct sink callers. The ChatSessionMemoryCapture path already resolves the
 * effective per-flush identity (per-session context + runtime fallback) and passes it via the
 * sink params, so identity forwarded to captureMemory's meta is whichever is present — the
 * sink-param value wins, the factory fallback covers identity-less params. Existing per-flush
 * settings+secret resolution behavior is untouched.
 */
export function createStashChatMemoryCaptureSink(
  store: ChatMemorySettingsReader,
  projectIdentity?: RuntimeProjectIdentity,
): ChatMemoryCaptureSink {
  return async ({ sessionId, events, rootDir, projectId, projectName, chatTitle }) => {
    try {
      const settings = await store.getSettings();
      const resolved = await resolveStashMemorySettings(store, settings);
      const effectiveProjectId = projectId ?? projectIdentity?.projectId ?? null;
      const effectiveProjectName =
        projectName != null
          ? projectName
          : projectIdentity?.projectId != null &&
              projectIdentity.projectName != null &&
              projectIdentity.projectId === effectiveProjectId
            ? projectIdentity.projectName
            : null;
      return await captureMemory(rootDir, resolved, sessionId, events, {
        projectRoot: rootDir,
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        ...(effectiveProjectName ? { projectName: effectiveProjectName } : {}),
        ...(chatTitle ? { chatTitle } : {}),
      });
    } catch {
      return { ok: false, inserted: 0, deduped: 0 };
    }
  };
}