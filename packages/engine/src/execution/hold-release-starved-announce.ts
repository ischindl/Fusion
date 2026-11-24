/*
FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 3, AC2):
Puts a card the release sweep never examined onto its own History.

Before this, "the sweep refused me" and "nobody ever looked at me" were indistinguishable on every
surface an operator reads. A refusal writes a `wipAdmissionStall` episode and a History line
(`WIP admission withheld: refused at <from> to <to> (gate: …)`), so a refused card is explainable. A card
behind the sweep's budget horizon wrote nothing at all, and on the measured board 222 cards were in that
state — RUFU-1061 and RUFU-1062 carried no episode while three cards created the same day did, which is
why the intake read an absent episode as proof of non-examination. That reading is strong but not
definitional: `wipAdmissionParkCodeForHeldReason` deliberately publishes nothing for the
`timer-not-elapsed`, `manual`, and `external-event` arms, so absence can also mean "examined, resting".
Visibility therefore comes from THIS sweep's own announcement, never from a missing record.

Why the writer sits in the sweep and not in a read-side derivation: the fact "this pass ran out of time
before reaching this card" exists only inside the pass, and RUFU-393's rule applies — a read-time
inference about elapsed time would be a second authority competing with the observer.

Two lines per card, and each is written once:
- the wait, while the card still stands behind the horizon, re-announced at most once per
  `WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS`;
- the terminal line, when a pass finally examines it, naming how many passes it waited. Without this
  half the first line is an accusation that never gets retracted on the surface where it was made.

Best-effort by contract, copied from `announceWipAdmissionPark`: the `logEntryOnce` seam with a
`logEntry` fallback for stores that lack it, and every failure swallowed. A History line that can fail a
release is worse than no History line, and the release decision was already made before this module is
reached.
*/
import type { TaskStore } from "@fusion/core";
import { schedulerLog } from "../logger.js";
import { NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES, NEVER_EVALUATED_ATTEMPT_MULTIPLIER } from "./release-queue.js";
import { WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS } from "./wip-admission-park.js";

/** A card the queue reports as waiting, with the position the queue itself placed it in. */
export interface NeverEvaluatedNotice {
  taskId: string;
  /** Consecutive truncated passes this card stood in the queue unevaluated. */
  passesWithoutEvaluation: number;
  /** 1-based position in the fairness queue, so the line says where the card stands, not who is ahead. */
  queuePosition: number;
}

/*
FNXC:HoldReleaseFairWindow 2026-11-24-06:20 (RUFU-1064 Code Review P0):
Three outcomes, because there are three and the first version collapsed two of them. `logEntryOnce` answers
`false` for "this key already fired inside the window" (task-store/audit-ops.ts `logEntryOnceImpl` returns
`{ appended: false }` on its duplicate probe), and that answer means NOTHING was written. Charging the
per-pass write cap for it was the defect: on a queue that advances by nothing the same head cards answer
`false` forever, the cap never refills, and the tail is silent in every pass — the exact AC2 outcome this
card exists to deliver. The caller therefore marks only `written` ids, and `suppressedCount` is the new
home for the skips so the number an operator reads cannot claim rows the store refused to write.
*/
type HistoryWriteOutcome = "written" | "suppressed" | "failed";

/** What one pass of announcements did, for the summary line and the tests. */
export interface NeverEvaluatedAnnouncementResult {
  /** History lines the store ACCEPTED. The per-pass write cap is charged to this number and nothing else. */
  announcedCount: number;
  /** Notices beyond the write cap or the attempt ceiling that went unannounced this pass. */
  cappedCount: number;
  /** Announcements the store refused — degraded History, an untouched sweep. */
  failedCount: number;
  /*
  Store answers of "already written in this window". Its own field because it is neither a write (it wrote
  nothing) nor a failure (the seam worked, and it worked correctly): reporting it under either would make
  `never-evaluated-announced=20` print on a pass that wrote zero rows, which is the overstatement the P0
  named on the operator's side of this defect.
  */
  suppressedCount: number;
  /** Ids the store accepted, so the caller can record the window on the queue and stop re-asking. */
  acceptedTaskIds: string[];
}

function emptyResult(): NeverEvaluatedAnnouncementResult {
  return { announcedCount: 0, cappedCount: 0, failedCount: 0, suppressedCount: 0, acceptedTaskIds: [] };
}

/** The duck-typed History seam, exactly the shape `announceWipAdmissionPark` consumes. */
type LogEntrySeam = {
  logEntryOnce?: (id: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => Promise<boolean>;
  logEntry?: (id: string, action: string, outcome?: string) => Promise<unknown>;
};

/*
FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 3):
The wait sentence, and why it is worded against the refusal sentence rather than beside it. The refusal
line says a NAMED GATE said no between two named columns. This says no gate refused it: the sweep's own
per-pass time budget ran out before it was reached. A reader who confuses the two reaches the wrong lever
entirely — the first points at capacity or a lane, the second at the sweep's cost, which is the
`slot-detail=` group RUFU-719 exists to break down. Pass count and queue position only: no paths, no
prompt text, and never another card's id, because the queue is a position and not a roster.
*/
export function neverEvaluatedWaitSentence(passes: number, queuePosition: number): string {
  return `Release sweep has not examined this card for ${passes} consecutive passes since this engine process started `
    + `(queue position ${queuePosition}; it stands behind the sweep's per-pass time budget and no gate refused it)`;
}

/** The retraction half: the card was finally examined, and the wait the queue measured is named. */
export function neverEvaluatedResolvedSentence(passes: number): string {
  return `Release sweep examined this card after ${passes} passes standing behind its per-pass time budget`;
}

/*
FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 3):
The dedupe key carries the announce WINDOW as a bucket, not just the card id. `windowMs` bounds the
repeat on any store that implements the once-seam honestly, but the `logEntry` fallback dedupes on
nothing and a key-only store would dedupe forever: an id-stable key would make the first line the only
line that ever gets written, including after the wait has grown tenfold. A bucket that flips once per
window is the shape RUFU-318 settled for — expiry by key shape, so the bound holds on every store that
can receive the line at all.

FNXC:HoldReleaseFairWindow 2026-11-24-06:20 (RUFU-1064 Code Review P0):
Exported, because the sweep now has to ask the same question the key does — "which window is this card
already heard from in?" — before it selects notices and again when it records what landed. A second
window calculation beside this one would be two authorities over one dedupe identity, and the caller's
marker and the key it dedupes on would disagree at exactly the boundary where the marker matters.
*/
export function announceBucket(nowMs: number): number {
  return Math.floor(nowMs / WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS);
}

async function writeHistoryOnce(
  store: TaskStore,
  taskId: string,
  action: string,
  dedupeKey: string,
): Promise<HistoryWriteOutcome> {
  const seam = store as unknown as LogEntrySeam;
  try {
    if (typeof seam.logEntryOnce === "function") {
      /*
      FNXC:HoldReleaseFairWindow 2026-11-24-06:20 (RUFU-1064 Code Review P0):
      The seam's boolean IS the answer to "did a row land", so it is returned and not discarded. A previous
      revision awaited the call and returned `true` unconditionally, which made a suppressed write look to
      its caller exactly like an accepted one and let dedupe answers spend the per-pass write cap.
      */
      const appended = await seam.logEntryOnce(taskId, {
        action,
        dedupeKey,
        windowMs: WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS,
        // `bucket` stays inside the key, never a separate field: the once-seam's signature is the key.
      });
      return appended ? "written" : "suppressed";
    }
    // No once-seam: a plain append always writes, so it is an accepted line, not a suppression.
    await seam.logEntry?.(taskId, action);
    return "written";
  } catch (err) {
    schedulerLog.warn(
      `Hold-release never-evaluated History line failed for ${taskId} (degraded): ${err instanceof Error ? err.message : String(err)}`,
    );
    return "failed";
  }
}

/*
FNXC:HoldReleaseFairWindow 2026-11-24-06:20 (RUFU-1064 Code Review P0):
One loop, two independent bounds, and a comment on why neither can be dropped.

- The WRITE cap (`cap`) bounds how many rows a pass may put in front of a human. It is charged only to
  accepted writes, so a queue that is not advancing keeps walking down to new cards every pass instead of
  re-asking the same head twenty times and calling that a full budget.
- The ATTEMPT ceiling (`cap * NEVER_EVALUATED_ATTEMPT_MULTIPLIER`) bounds awaited store round-trips. It is
  unreachable in normal operation, because `waitingToAnnounce` hands back only cards that have not spoken
  in this window; it exists for a store whose dedupe disagrees with this queue's marker, where every call
  would answer "already written" and, with only the write cap in place, one pass would cost `queue.size`
  awaits at 5000-deep. Bounded work per pass is RUFU-871's rule for a diagnostic that runs while the phase
  it describes is already out of budget.

Both bounds report rather than swallow: excess notices land in `cappedCount`, skips in `suppressedCount`.
*/
async function announceLoop<T extends { taskId: string; passesWithoutEvaluation: number }>(
  store: TaskStore,
  notices: readonly T[],
  cap: number,
  nowMs: number,
  keyPrefix: string,
  sentence: (notice: T) => string,
): Promise<NeverEvaluatedAnnouncementResult> {
  const result = emptyResult();
  const attemptCeiling = Math.max(0, Math.floor(cap)) * NEVER_EVALUATED_ATTEMPT_MULTIPLIER;
  let attempts = 0;
  for (const notice of notices) {
    if (result.announcedCount >= cap || attempts >= attemptCeiling) {
      result.cappedCount += 1;
      continue;
    }
    attempts += 1;
    const outcome = await writeHistoryOnce(
      store,
      notice.taskId,
      sentence(notice),
      `${keyPrefix}:${notice.taskId}:${announceBucket(nowMs)}`,
    );
    if (outcome === "written") {
      result.announcedCount += 1;
      result.acceptedTaskIds.push(notice.taskId);
    } else if (outcome === "suppressed") result.suppressedCount += 1;
    else result.failedCount += 1;
  }
  return result;
}

/**
 * Announce the cards standing behind the horizon, longest-waiting first, bounded by `cap` ACCEPTED lines
 * so a 222-card starved population cannot write 222 History rows in the pass that discovers it — and
 * bounded by the attempt ceiling so it also cannot spend that exhausted pass asking about cards the store
 * has already heard from. Returns the accepted ids so the caller can mark the window on the queue.
 */
export async function announceNeverEvaluatedCards(
  store: TaskStore,
  notices: readonly NeverEvaluatedNotice[],
  cap: number,
  nowMs: number,
): Promise<NeverEvaluatedAnnouncementResult> {
  return announceLoop(
    store,
    notices,
    cap,
    nowMs,
    "release-sweep-never-evaluated",
    (notice) => neverEvaluatedWaitSentence(notice.passesWithoutEvaluation, notice.queuePosition),
  );
}

/**
 * Retire the announcement on every card this pass finally examined, naming the wait it measured. Bounded
 * by the same cap and for the same reason: the pass that frees a starved cohort must not spend its own
 * remaining budget narrating every release from it.
 *
 * The floor is the SAME count the wait line needed, so a retraction exists only where a claim was ever
 * made. A card that deferred for one ordinary pass and was then examined must not gain a line about
 * starvation it never had.
 */
export async function announceNeverEvaluatedResolved(
  store: TaskStore,
  resolved: readonly { taskId: string; passesWithoutEvaluation: number }[],
  cap: number,
  nowMs: number,
  minPasses: number = NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES,
): Promise<NeverEvaluatedAnnouncementResult> {
  const qualifying = resolved.filter((entry) => entry.passesWithoutEvaluation >= minPasses);
  return announceLoop(
    store,
    qualifying,
    cap,
    nowMs,
    "release-sweep-never-evaluated-resolved",
    (notice) => neverEvaluatedResolvedSentence(notice.passesWithoutEvaluation),
  );
}
