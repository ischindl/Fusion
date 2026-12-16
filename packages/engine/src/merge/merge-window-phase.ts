/*
FNXC:MergeWindowPhase 2026-12-09-09:12 (RUFU-1392):
The engine-side authoring half of the merge-window phase episode. ONE module owns every writer, so
the five merge-window producers cannot drift into five spellings of the same write: each takes a
task, hands the observation to core's `mergeWindowPhaseWrite` (the single refresh-floor and
code-change decider), writes the returned episode as a KEY-LEVEL `sourceMetadataPatch` through
`store.updateTask`, and mirrors one History line through the duck-typed once-seam with a
`logEntry` fallback.

Contract every writer here obeys (and the module's tests pin):

- **No lifecycle writes.** The patch carries the episode key and nothing else: no `status`, no
  `error`, no `pausedReason`, no column move, no counter reset. The merge door keeps asking its own
  authorities directly; this module only records where in the merge window the card stands.
- **Never throws into the caller.** A store failure is logged and reported as `{accepted:false}`.
  A storage hiccup must not turn an explain-the-wait marker into a merge failure.
- **Zero writes when nothing changed.** Core returns `undefined` for an unchanged episode inside
  the refresh floor, and this module then performs NO write and NO History line — recording
  nothing is the correct outcome, not a failure to record. That bound is what keeps a poll arm
  from re-bumping `updatedAt` (which `isRetryCooldownElapsed` measures from) at the observation
  rate.
- **One History line per published episode**, deduped by an episode-specific key so a sustained
  phase re-announces at most once per window. A caller that already writes its own History line
  for the same fact (the tip-advance rebuild line, the integration-land wait line) passes
  `announce:false` and keeps its own line — the card still gets exactly one sentence.
*/
import {
  MERGE_WINDOW_PHASE_METADATA_KEY,
  MERGE_WINDOW_PHASE_SENTENCES,
  mergeWindowPhaseAgeMs,
  mergeWindowPhaseWrite,
  readMergeWindowPhase,
  type MergeWindowPhaseObservation,
  type Task,
  type TaskMergeWindowPhaseEpisode,
  type TaskStore,
} from "@fusion/core";
import { executorLog } from "../logger.js";

/** How long an unchanged phase episode waits before its History mirror may announce again. */
const MERGE_WINDOW_ANNOUNCE_WINDOW_MS = 60 * 60_000;

/** Options one authoring site may pass to tune the History mirror. */
export interface MergeWindowPhaseAuthorOptions {
  /**
   * Suppress this module's own History line when the CALLER already writes one for the same fact
   * (the tip-advance rebuild line, the integration-land contention wait line). The episode write
   * still happens; only the mirror is withheld, so the card keeps exactly one sentence.
   */
  announce?: boolean;
  /**
   * Dedupe key override. The integration-land contention arm reuses its existing
   * `integration-land-wait:<holder>:<leaseKey>` key so both writers land on the same once-seam and
   * the card gets exactly one History line for the wait.
   */
  dedupeKey?: string;
  /** History mirror window override (defaults to `MERGE_WINDOW_ANNOUNCE_WINDOW_MS`). */
  announceWindowMs?: number;
  /** Observation clock; defaults to `Date.now()`. Tests pass a fixed clock. */
  now?: number;
}

export interface MergeWindowPhaseAuthorResult {
  /** True when an episode was written (or refreshed past the floor). False means nothing changed. */
  accepted: boolean;
  /** The episode now on the row, when one was accepted. */
  episode?: TaskMergeWindowPhaseEpisode;
}

/**
 * One History sentence per phase code. The fixed clause comes from core's
 * `MERGE_WINDOW_PHASE_SENTENCES` table (the same literal the dashboard chip renders), and the
 * measured forensics ride alongside: who the merge waits behind, when the hold expires, which
 * rebuild of the ceiling is being carried, and how long the window has been open — the age is
 * measured from the episode's own `firstAt`, never from the row clock.
 */
export function mergeWindowPhaseHistoryLine(episode: TaskMergeWindowPhaseEpisode, nowMs: number = Date.now()): string {
  const base = MERGE_WINDOW_PHASE_SENTENCES[episode.code];
  const details: string[] = [];
  if (episode.holderTaskId) details.push(`holder ${episode.holderTaskId}`);
  if (episode.untilAt) details.push(`until ${episode.untilAt}`);
  if (episode.rebuildCount !== undefined && episode.maxRebuilds !== undefined) {
    details.push(`rebuild ${String(episode.rebuildCount)}/${String(episode.maxRebuilds)}`);
  }
  const ageMs = mergeWindowPhaseAgeMs(episode, nowMs);
  if (ageMs !== undefined) details.push(`open for ${formatDurationMs(ageMs)}`);
  return details.length > 0 ? `${base} (${details.join(", ")})` : base;
}

function formatDurationMs(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${String(minutes)}m`;
  return `${String(Math.floor(minutes / 60))}h${String(minutes % 60)}m`;
}

/**
 * Author (or refresh) the merge-window phase episode for one card.
 *
 * Returns `{accepted:false}` when the observation changed nothing inside the refresh floor, when
 * the store refused the write, or when the task row cannot be resolved — never throws. The
 * caller's merge decision is untouched in every one of those outcomes.
 */
export async function authorMergeWindowPhase(
  store: TaskStore,
  task: Pick<Task, "id" | "sourceMetadata"> | string,
  observation: MergeWindowPhaseObservation,
  options: MergeWindowPhaseAuthorOptions = {},
): Promise<MergeWindowPhaseAuthorResult> {
  const now = options.now ?? Date.now();
  const taskId = typeof task === "string" ? task : task.id;
  let sourceMetadata: Record<string, unknown> | undefined;
  if (typeof task === "string") {
    /*
    FNXC:MergeWindowPhase 2026-12-09-09:30 (RUFU-1392):
    The landing closures hold only the task id, so the row read lives HERE — behind the same
    best-effort guard — instead of being duplicated at every call site. An unreadable OR absent row
    degrades to NO write: guessing the existing episode would defeat the refresh floor, and writing
    to a row that cannot be read would fabricate one. Silence keeps it.
    */
    try {
      const row = await store.getTask(taskId);
      if (!row) return { accepted: false };
      sourceMetadata = row.sourceMetadata;
    } catch {
      return { accepted: false };
    }
  } else {
    sourceMetadata = task.sourceMetadata;
  }
  const existing = readMergeWindowPhase(sourceMetadata);
  /*
  FNXC:MergeWindowPhase 2026-12-09-10:05 (RUFU-1392):
  The live-cooldown read guard, and the sharpest hazard this module owns. The refresh floor alone is
  NOT enough for `merge-cooldown-hold`: every accepted write bumps `task.updatedAt`, and
  `isRetryCooldownElapsed` measures the cooldown from exactly that clock. A poll arm that refreshed
  a live cooldown episode every floor window would therefore RESTART the cooldown it describes, and
  a card at the retry cap would wait forever. So a cooldown episode whose `untilAt` is still in the
  future is skipped ENTIRELY — no write, no History line — until it expires. At most one authoring
  write per cooldown episode; the episode's own `untilAt` is the door out.
  */
  if (
    observation.code === "merge-cooldown-hold"
    && existing?.code === "merge-cooldown-hold"
    && existing.untilAt !== undefined
    && Date.parse(existing.untilAt) > now
  ) {
    return { accepted: false };
  }
  const episode = mergeWindowPhaseWrite(existing, observation, now);
  if (!episode) return { accepted: false };
  try {
    await store.updateTask(taskId, {
      sourceMetadataPatch: { [MERGE_WINDOW_PHASE_METADATA_KEY]: episode },
    });
  } catch (err) {
    executorLog.warn(
      `${taskId}: merge-window phase write failed (${err instanceof Error ? err.message : String(err)})`,
    );
    return { accepted: false };
  }
  if (options.announce !== false) {
    await announceMergeWindowPhase(store, taskId, episode, options);
  }
  return { accepted: true, episode };
}

/**
 * Mirror the episode onto the card's History through the duck-typed once-seam. Every failure is
 * swallowed: the durable episode is already committed, and an unwriteable History line must never
 * become a merge failure. A store without `logEntryOnce` keeps the `logEntry` fallback.
 */
async function announceMergeWindowPhase(
  store: TaskStore,
  taskId: string,
  episode: TaskMergeWindowPhaseEpisode,
  options: MergeWindowPhaseAuthorOptions,
): Promise<void> {
  const seam = store as unknown as {
    logEntryOnce?: (id: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => Promise<boolean>;
    logEntry?: (id: string, action: string, outcome?: string) => Promise<unknown>;
  };
  const dedupeKey = options.dedupeKey ?? `merge-window-phase:${episode.code}:${episode.firstAt}`;
  try {
    const action = mergeWindowPhaseHistoryLine(episode, options.now ?? Date.now());
    if (typeof seam.logEntryOnce === "function") {
      await seam.logEntryOnce(taskId, {
        action,
        outcome: "MergeWindowPhase",
        dedupeKey,
        windowMs: options.announceWindowMs ?? MERGE_WINDOW_ANNOUNCE_WINDOW_MS,
      });
      return;
    }
    await seam.logEntry?.(taskId, action, "MergeWindowPhase");
  } catch {
    // Degraded History only — the durable episode is already committed.
  }
}