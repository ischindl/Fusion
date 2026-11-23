import {
  NO_PROGRESS_RELEASE_DEFER_CEILING_MS,
  noProgressReleaseDeferralMs,
} from "./continuation-drain-constants.js";
import type { Task, TaskStore } from "@fusion/core";

/*
FNXC:WorkItemNoProgressBackoff 2026-11-19-01:32 (RUFU-642):
The task-keyed episode behind the release bound, in its own leaf for the same structural reason
RUFU-1050 moved the drain's sizing constants here: the writer lives in the executor lane
(`executor/execute-workflow-graph.ts`, the graph's `suspended` disposition) and the reader lives in
the runtime lane (`runtimes/in-process-runtime.ts`, `settlePlanningContinuationDispatch`). The
runtime already imports the executor barrel, and that barrel reaches this file's writer, so a
carrier owned by either side is a cycle. A leaf that imports nothing but the sizing constants is
the only shape both can reach.

Why the observation happens at the suspend site and not at the release: RUFU-442's memo
(`executor/run-suspended-notice.ts`) is the ONE existing consumer of this exact observation, and it
returns early on 71 of every 72 identical cycles. That suppression is correct for an audit row and
fatal for a release bound, because the 71 suppressed cycles are the metronome. Measured on the
skeny board: card SKEN-007 wrote 449 bounded suspend notices against ~32 300 transition rows on the
same work item, a ratio of about 72 : 1. A bound fed downstream of that `return` would advance once
per 5 minutes while the loop kept its 4,8 s cadence. So the observation is recorded BEFORE the
notice gate and the two consumers now read the same event with independent bounds.

Keyed by task id, per RUFU-442's measured lesson (SANE-556): a key containing continuation identity
churns by construction on every re-dispatch, so every cycle looks like a first-time wait. The
runId/nodeInstanceId must never enter this map's key, and the wait identity it stores is the
notice's own signature.

Process-local by decision, not by omission: a restart resets the rung to immediate, which is the
same reset semantics RUFU-442's memo has and the same trade the drain's own per-process accounting
makes. It writes nothing, so it cannot be a lifecycle dependency, and it holds one small record per
stalled card, bounded by the number of cards that are simultaneously stalled.
*/

/** One card's remembered no-progress wait: which condition, how deep into the ladder, seen when. */
interface NoProgressEpisode {
  /** RUFU-442's wait identity: node | reason | fromColumn->toColumn. */
  signature: string;
  /** How many times this identical wait has been observed. 0 = owed its first immediate release. */
  rung: number;
  firstAt: number;
  lastAt: number;
  /** Set by an observation, cleared by the release that consumed it. Distinguishes a wait from progress. */
  observed: boolean;
  /** The task-row fingerprint at the last release, so progress is detectable without a new read. */
  progressToken?: string;
}

const episodes = new Map<string, NoProgressEpisode>();

export interface NoProgressReleaseDeferral {
  /** How long to keep the released row out of the due window. 0 means release it immediately. */
  deferMs: number;
  /** Which rung produced `deferMs`; 0 is the first occurrence of this wait identity. */
  rung: number;
  /** True on the rung that first engages the bound — the only rung worth narrating. */
  firstDeferral: boolean;
  /** When this card's episode began, so a notice can state how long the wait has run. */
  firstAt: number;
  /** The wait identity carried into the History dedupe key, so a NEW condition announces immediately. */
  signature: string;
}

/**
 * Record that this card's graph run ended in a wait, at the observation site, BEFORE RUFU-442's
 * notice gate.
 *
 * The rung advances HERE and not at the release, because only this call proves the cycle repeated.
 * A release that advanced its own counter would keep deepening the ladder for a card that was doing
 * real work between waits, and would cost latency to exactly the cards the bound must not touch.
 *
 * Idempotent within a cycle and free of any store call: a wait whose restatement the notice drops
 * still reaches this function, which is the whole point. A signature change replaces the episode,
 * because a different node, reason, or column boundary is a new condition that owes an immediate
 * report.
 */
export function noteNoProgressWorkflowWait(
  taskId: string,
  signature: string,
  now: number = Date.now(),
): void {
  const existing = episodes.get(taskId);
  if (!existing) {
    episodes.set(taskId, { signature, rung: 0, firstAt: now, lastAt: now, observed: true });
    return;
  }
  if (existing.signature !== signature) {
    episodes.set(taskId, { signature, rung: 0, firstAt: now, lastAt: now, observed: true });
    return;
  }
  if (!existing.observed) existing.rung += 1;
  existing.observed = true;
  existing.lastAt = now;
}

/**
 * The release seam's synchronous read: does this card's next release owe a bound, and how deep?
 *
 * A card whose run did NOT end in a wait since the last release answers immediate and is forgotten:
 * progress is the ladder's clearing arm, and the observation flag is what distinguishes the two.
 * `progressToken` is the settle seam's own cheap fingerprint of the row it had to read anyway
 * (column, status, step-result count); a token that CHANGED says the card moved even though it is
 * waiting again, so the bound restarts rather than inheriting a debt from a finished wait.
 */
export function takeNoProgressReleaseDeferral(
  taskId: string,
  progressToken: string,
  now: number = Date.now(),
): NoProgressReleaseDeferral {
  const episode = episodes.get(taskId);
  if (!episode) {
    return { deferMs: 0, rung: 0, firstDeferral: false, firstAt: now, signature: "" };
  }
  if (!episode.observed) {
    episodes.delete(taskId);
    return { deferMs: 0, rung: 0, firstDeferral: false, firstAt: now, signature: "" };
  }
  episode.observed = false;
  if (episode.progressToken !== undefined && episode.progressToken !== progressToken) {
    episode.rung = 0;
  }
  episode.progressToken = progressToken;
  episode.lastAt = now;
  const rung = episode.rung;
  return {
    deferMs: noProgressReleaseDeferralMs(rung),
    rung,
    firstDeferral: rung === 1,
    firstAt: episode.firstAt,
    signature: episode.signature,
  };
}

/** Forget this card's wait. Called on every resolving arm, so progress and supersession reset the ladder. */
export function clearNoProgressWorkflowWait(taskId: string): void {
  episodes.delete(taskId);
}

/** Is a bound currently armed for this card? Read-only, for diagnostics and tests. */
export function noProgressWorkflowWaitDepth(taskId: string): number {
  return episodes.get(taskId)?.rung ?? 0;
}

/** Drop every remembered wait (engine stop / tests). */
export function resetNoProgressWorkflowWaitState(): void {
  episodes.clear();
}

/**
 * The task-row fingerprint that tells the bound whether this card is still stuck in the SAME place.
 *
 * Column, status, and step-result count are what a card crossing a boundary actually changes.
 * `updatedAt` deliberately is NOT in it: any writer at all bumps that clock, and a fingerprint that
 * churns would reset the ladder every cycle — which is precisely the RUFU-442 defect (an identity
 * whose fields churn by construction turns every repeat into a first occurrence). It costs nothing
 * at the release site, because `settlePlanningContinuationDispatch` already reads the task to decide
 * whether the card is waiting, so the bound adds no read and no await.
 */
export function noProgressTaskProgressToken(task: Task): string {
  const stepCount = task.workflowStepResults ? Object.keys(task.workflowStepResults).length : 0;
  return `${task.column}|${task.status ?? "-"}|${stepCount}`;
}

/*
FNXC:WorkItemNoProgressBackoff 2026-11-19-19:44 (RUFU-642):
The dedupe key carries the wait SIGNATURE, not just the card id, so a card that begins waiting on a
DIFFERENT condition (other node, reason, or boundary) announces immediately instead of being swallowed
by the previous condition's window. Keying on the card alone made the line read "this card is bounded"
while the sentence on it described a wait the card no longer has.

FNXC:WorkItemNoProgressBackoff 2026-11-19-01:32 (RUFU-642):
The card-History mirror for a release that engaged the bound. Modelled on RUFU-393's park mirror: one
line on the rung that ENGAGES the bound, deduped by a window WIDER than the ladder's own ceiling. A
sustained stall says it once and then goes quiet, because the rung only returns to 1 after the card
progresses or waits on a different condition; the window is what stops that re-engagement - a card that
keeps briefly progressing and re-stalling - from becoming one History line per cycle.

Deliberately NOT awaited. Every other statement in the release path is allowed to DECIDE a release;
this one may only describe it. An awaited mirror would let an absent, throwing, or HANGING log sink
delay the release CAS behind it, and RUFU-442 / FN-9175 exist precisely because telemetry that sits
in front of a decision becomes that decision. The write stays idempotent through `logEntryOnce`, and
a store without that seam keeps the plain `logEntry` fallback, exactly as RUFU-393's mirror does.
*/
export function announceNoProgressReleaseBound(
  store: TaskStore,
  taskId: string,
  deferral: NoProgressReleaseDeferral,
): void {
  const seam = store as unknown as {
    logEntryOnce?: (id: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => Promise<boolean>;
    logEntry?: (id: string, action: string, outcome?: string) => Promise<unknown>;
  };
  const action = `Work item is still waiting on the same condition, so its retries are now bounded: about every ${Math.round(
    noProgressReleaseDeferralMs(deferral.rung) / 1000
  )} s, growing with each identical wait up to ${Math.round(
    NO_PROGRESS_RELEASE_DEFER_CEILING_MS / 1000
  )} s. Its attempt count is not incremented and the board row stays where it is.`;
  void (async () => {
    try {
      if (typeof seam.logEntryOnce === "function") {
        await seam.logEntryOnce(taskId, {
          action,
          dedupeKey: `no-progress-release:${taskId}:${deferral.signature}`,
          windowMs: NO_PROGRESS_RELEASE_ANNOUNCE_WINDOW_MS,
        });
        return;
      }
      await seam.logEntry?.(taskId, action);
    } catch {
      // Degraded History only — the release itself already committed.
    }
  })();
}

/**
 * FNXC:WorkItemNoProgressBackoff 2026-11-19-01:32 (RUFU-642):
 * The card-History mirror's re-announcement window, deliberately WIDER than the ladder's ceiling:
 * the ceiling is already 6 min, so a notice keyed to it would fire on every saturated cycle, and a
 * History line is something an operator reads. 15 min states "still waiting, now bounded" about
 * four times an hour at the worst cadence instead of 240 times. The wait signature stays in the
 * dedupe key, so a NEW condition (different node, reason, or boundary) announces immediately
 * regardless of the window — the same rule RUFU-393's `WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS`
 * states, sized here against this ladder's own horizon instead of copied from a different seam.
 */
export const NO_PROGRESS_RELEASE_ANNOUNCE_WINDOW_MS = 15 * 60_000;
