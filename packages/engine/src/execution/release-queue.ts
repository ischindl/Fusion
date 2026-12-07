/*
FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 1):
The hold→WIP release sweep's fairness queue: a bounded FIFO whose head is REMOVED by the pass that
evaluated it, so the queue advances by what a pass actually did instead of by what it remembered.

It replaces a capped rotation window that was rewritten whole on every truncated pass. The replaced
statement was `deferredTailsByProject.set(projectKey, nonArmedTail.slice(0, MAX_ROTATED_DEFERRED_IDS))`,
a `Map.set`, so each pass REPLACED the entire pending set with the front 500 ids of the slice sitting
behind its own break. Two consequences followed from that one statement, and neither is visible on the
summary line an operator reads:

1. Ids deeper than index 500 entered neither the window nor queue-order priority. The just-evaluated ids
   fell behind the break too, so they refilled the window ahead of the never-reached deep ids, and the
   window's occupancy stayed at the cap forever. Field evidence for that shape is the line RUFU-698 was
   written to explain and could not fully explain: `budget-truncated unevaluated=700, scanned=873,
   rotated-deferred=500, released=0` on every pass, with the RUFU-1064 bucket table showing 9 of 164 and
   3 of 58 cards in the newest id ranges ever carrying a release episode. RUFU-698's own comment called
   the cap "bounded twice … costs nothing in fairness"; that was true of an earlier shape that let
   `takeDeferredFront` re-prioritise the whole tail and false of a window replaced whole.
2. A truncated pass could advance nothing and the number still printed. `rotated-deferred` named the ids
   carried INTO the pass, never the ids it moved on, so a pass that spent its whole budget inside the
   armed front partition (RUFU-807's `armedFront` sits AHEAD of the non-armed window) read on the line
   exactly like a pass that advanced the queue by fifty cards.

So bounding and advancing are separate operations here, and each has its own number:
- `prune(awaitingReleaseIds)` drops ids that no longer await a release: a card that left the board (a deleted
  or archived member at the head is capacity nothing can return) or one this pass can PROVE is outside the hold
  lane. It does not drop a card the pass merely skipped — see `windowExcluding` and the retained-position note
  on `prune` itself.
- `window(limit)` hands the caller the head run in queue order — the ids that compete first this pass.
  Its `limit` is RUFU-698's window, not this queue's memory bound; the two numbers answer different
  questions and the queue deliberately keeps only the second.
- `consume(evaluatedTaskIds)` is driven by the pass's OWN record of who it examined, the same
  `Set` `clearHoldReleaseStarvationBadges` already treats as the sole authority. A count or a break
  index would be a second opinion about one fact, and this module's whole thesis is that the queue
  advances on measurement. It returns the ids it removed with the wait each one had accumulated, which
  is what lets the caller say "examined after N passes" without a third counter.
- `enqueue(ids)` appends to the TAIL and skips members. This is the half that replaces the
  whole-map-replace: an already-queued id is never re-stamped or re-appended, so a card that waits keeps
  its position instead of being pushed behind every newly-deferred card by the next pass. Because a
  card the pass evaluated is gone before the enqueue runs, an id that was served cannot re-enter ahead
  of an id that never was — which is precisely the displacement that livelocked a naive queue at the
  capacity ceiling on a board larger than it.
- `deferRemaining(exemptTaskIds?)` grows the per-entry wait and `waitingToAnnounce(passes, bucket, limit, excludeTaskIds?)` is
  the announcement trigger. Both take the pass's own refusal set: a card the pass pushed onto `result.held` was
  examined and answered, even on the one arm whose evaluation the deadline cut short, so it neither ages nor is
  selectable. Since RUFU-1296 Step 2 the same exemption also carries the pass's SKIP set — a member it
  deliberately did not examine (paused, inside its `nextRecoveryAt`, premise-parked) keeps its POSITION but not
  its claim on a History line, because that card's condition is already narrated on its own face.
  A third rule lives with its caller, not here: only a card a pass COULD have evaluated is ever `enqueue`d, because the truncation tail is a slice of the ordered board and cards outside the hold lane await
  no release and must not hold a slot or a sentence. Retention is not carrying: an already-queued skipped
  member stays where it stands, and a skipped card is never newly appended.

The armed-priority partition's MEMBERSHIP is not modelled here — which ids are armed comes from the
continuation read, and this module stays the owner of how one partition ADVANCES. What changed for
RUFU-1064/RUFU-1067 (see `weaveDeferredFronts` in `hold-release.ts`) is which partition LEADS: the two
front streams are woven one slot apiece and the leading stream alternates pass to pass, so the head of
this queue is reached within one extra pass of any pass that evaluates a card at all. The armed stream can
no longer consume the whole front, which is the difference between a queue that waits and a queue that
starves. The armed partition's own tail map and RUFU-1167's deficit ordering are untouched.

**Honest exceptions, both of which the summary line and `docs/architecture.md` must state:**
- The queue is process-local. A restart forgets it and the next pass rebuilds it from its own
  truncation, exactly as RUFU-704 described the rotation window. Nothing here survives a restart, and no
  History line this module feeds may claim a wait longer than the process has observed.

FNXC:HoldReleaseFairnessProgress 2026-11-30-14:12 (RUFU-1207 Step 5):
The second exception below used to read: "Under sustained armed-front pressure the queue can stand still
indefinitely; that state is REPORTED (`fairness-advanced=0`)". It is retired rather than reworded, because
`weaveDeferredFronts` + the alternating `takeDeferredLead` destroyed the mechanism it described: an armed
front can now cost the queue head at most ONE pass, and the pass after it leads with the deferred stream.
Keeping the sentence would have been worse than stale — it told a reader that no fix was possible, which is
the excuse shape this card's whole existence disproves. What genuinely remains is a pass that evaluates
NO card at all (the budget dies on the first card), and that pass advances nothing by construction: the
weave reorders a reach, it cannot create one. `fairness-advanced=0` is the report for that pass, and
`hold-release-sweep-fairness-progress.test.ts` proves the bounded version of the claim from the head card's
own durable outcome — a History line it received — rather than from any counter on the pass.

- A pass that evaluates no card at all advances nothing. The weave reorders which card the reach touches;
  it cannot widen the reach, so a pass whose budget dies on the first card consumes nothing from the
  queue. That state is REPORTED (`fairness-advanced=0`), never counted toward the pass bound, and the
  cards standing in the queue still get their own History line.
*/

/*
FNXC:HoldReleaseRetainedPosition 2026-12-07-12:39 (RUFU-1296 Step 2):
What the `fairness-queue` field means changed, and a reader who carries the old meaning reads a false wedge.
Since the sweep stopped evicting cards it merely skipped, the count is "cards that await a release", not
"cards a pass could have evaluated": a paused or backed-off member is included, and was not before. The pair
that keeps the two populations from being confused is on the other side of this class — a retained skipped
member is aged nothing and announced nothing (the caller's exemption set), so the number can rise while no
new History line is written. `fairness-advanced` remains the only field that reports movement, and
`hold-release-sweep-transient-skip-keeps-queue-position.test.ts` pins the retention that made the count wider.
*/

/*
FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 1):
The memory bound on the queue's own pending set — deliberately a DIFFERENT number from
`MAX_ROTATED_DEFERRED_IDS`, which stays the size of the window one pass places at the front of its
order. The distinction is what makes the pass bound true: ids deeper than the WINDOW are not deeper
than the QUEUE, so they are carried, in order, and rise into a later window instead of waiting for a
window that is permanently full of already-served ids.

Sized against the measured shape rather than invented: the worst pass this card has evidence for held
873 candidates with 700 left unevaluated, and the ceiling is ~6x that waiting population. One entry is
an id string plus two small numbers; at the ceiling the queue costs less memory than the sweep's own
candidate list did one pass earlier in the same call, which is the bound that actually matters here —
a bound that refused ids was the defect this module exists to remove.

An id the ceiling cannot hold is REFUSED AND COUNTED (`enqueue`'s return), never silently dropped: the
old `.slice(0, 500)` lost the same information and printed nothing about it.
*/
export const RELEASE_QUEUE_CAPACITY = 5000;

/*
FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 3):
How many consecutive truncated passes a card may stand unevaluated before it is allowed to speak on its
own History. Three, because one or two is ordinary queue traffic the sweep resolves on its own next
turn, and the line must not train an operator to ignore it — the same reasoning that keeps
`wip-admission-park.ts` silent for the two ordinary resting gates. The counter is this queue's own
per-entry state: RUFU-807's `holdReleaseStarvation` episode is written for ARMED cards only and a
never-evaluated non-armed card has no episode to read, so a fourth counting structure is not an option
either — this one is the queue's measurement of the fact the queue exists to make.
*/
export const NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES = 3;

/*
FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 3):
Hard cap on History lines one truncating pass may write for never-evaluated cards. Measured on this
project's own board, 222 cards sit behind the horizon with no episode of any kind: uncapped, the FIRST
truncating pass after this lands would write 222 rows at once, charged to the sweep that is already out
of budget — the RUFU-871 defect (diagnostics billed to the phase they describe) re-authored one boundary
later. `MAX_STARVATION_WRITES_PER_PASS` is 100 and is the cap for WRITES that change a badge; this one
is lower because a History line is read by a human, and the announcement repeats on a window floor
anyway, so a population is walked over several passes instead of all at once.

FNXC:HoldReleaseFairWindow 2026-11-24-06:20 (RUFU-1064 Code Review P0):
That last clause — "walked over several passes" — is a PROMISE about the cap, and the first version of
this file broke it. The cap was charged to every store call, including the ones the store answered
"already written in this window", so on a queue that is not advancing (Hole D: the armed partition eats
the budget and `consume` drains nothing) the same head cards were re-asked every pass, every suppression
burned a slot, and cards past position 20 never spoke in any pass. The cap therefore counts ACCEPTED
writes only (`announceNeverEvaluatedCards`' result), and the number of awaited store calls a pass may make
is bounded separately by `MAX_NEVER_EVALUATED_ANNOUNCEMENTS_PER_PASS * NEVER_EVALUATED_ATTEMPT_MULTIPLIER`.
Both bounds are needed and neither implies the other: without the first, a dedupe answer silences the tail;
without the second, a store that answers "already written" to cards this queue never announced turns one
pass into `queue.size` awaited round-trips. `waitingToAnnounce` is what keeps the second one from ever
being reached in normal operation: it hands back only the cards that have not spoken in the current
window, so a pass asks the store about `cap` cards and not about its whole pending set.
*/
export const MAX_NEVER_EVALUATED_ANNOUNCEMENTS_PER_PASS = 20;

/*
FNXC:HoldReleaseFairWindow 2026-11-24-06:20 (RUFU-1064 Code Review P0):
The hostile-store backstop multiplier. Sized so the ceiling can only ever be reached by store answers this
queue did not ask for: `waitingToAnnounce` already excludes every card that spoke in the current window, so
the expected awaited-call count in a pass is the accepted-write cap itself, and 4x that is slack for
failures and for a store whose dedupe window disagrees with this bucket. Past it the pass stops asking and
reports the excess as capped rather than spending a scheduler tick on round-trips that write nothing.
*/
export const NEVER_EVALUATED_ATTEMPT_MULTIPLIER = 4;

/** One card standing in the queue, with the wait the queue itself measured. */
export interface ReleaseQueueEntry {
  taskId: string;
  /**
   * Consecutive truncated passes this pass ended without evaluating the card. 1 on the pass that first
   * deferred it. Reset by leaving the queue, which is the only way a wait ever ends.
   */
  passesWithoutEvaluation: number;
  /**
   * Announce window this entry was last ACCEPTED into, set by `markAnnounced` only after the store said it
   * wrote the line. A call-avoidance marker and nothing more: the store's `logEntryOnce` stays the sole
   * authority on whether a History row exists, and a marker that is wrong in the conservative direction
   * (we think it spoke, the store's window has already rolled) costs one repeated line at the NEXT window
   * boundary, never a silent card. Skipped on a re-enqueue, because a new entry object is a new wait and a
   * new wait earns a new claim.
   */
  lastAnnouncedBucket?: number;
}

/** A card entitled to speak this pass, with the position the queue itself placed it at. */
export interface ReleaseQueueNotice extends ReleaseQueueEntry {
  /** 1-based position in queue order, so the line says where the card stands without naming another card. */
  queuePosition: number;
}

/**
 * One entry per queued id, in queue order, head first. `Map` gives O(1) membership for `enqueue`'s
 * skip and O(1) removal for `consume`, and its iteration order IS the queue order — insertion order is
 * exactly "the order the queue received them", which is the fairness property.
 */
export class ReleaseQueue {
  readonly capacity: number;

  #entries = new Map<string, ReleaseQueueEntry>();

  constructor(capacity: number = RELEASE_QUEUE_CAPACITY) {
    this.capacity = capacity;
  }

  /** Ids currently waiting, in queue order, head first. A read; consumes and reorders nothing. */
  get ids(): string[] {
    return [...this.#entries.keys()];
  }

  get size(): number {
    return this.#entries.size;
  }

  /**
   * Forget ids that are no longer candidates. Returns the ids removed, for the caller's test and log.
   *
   * A vanished card must not be able to block the head: an entry the pass can neither evaluate nor drop
   * is a queue that stops advancing while still printing a rotation count.
   */
  /*
  FNXC:HoldReleaseRetainedPosition 2026-12-07-12:39 (RUFU-1296 Step 2):
  This method's parameter used to be fed `sweepCandidateIds` — "ids the pass could evaluate" — and that made
  the sweep's own SKIP an eviction. A paused card, one inside its `nextRecoveryAt` backoff, or a premise-parked
  card is not a candidate this pass, so it was removed from the queue mid-wait and, when its condition lifted,
  re-entered at the TAIL behind every card deferred after it. One pass of pause cost the whole queue depth of
  waiting, and RUFU-1064's head-slot guarantee was paid for it: the same argument that legitimately removes a
  card which LEFT the board says nothing about a card that stayed and was not examinable.

  The authority is now "this card no longer awaits a release", which the caller proves from the board read plus
  `isHeldTask`, and never from the skip predicate. Nothing in this class changed: only the argument it is handed.
  */
  prune(candidateIds: Iterable<string>): string[] {
    if (this.#entries.size === 0) return [];
    const present = new Set(candidateIds);
    const gone: string[] = [];
    for (const id of this.#entries.keys()) if (!present.has(id)) gone.push(id);
    for (const id of gone) this.#entries.delete(id);
    return gone;
  }

  /** The head run a pass should place first, at most `limit` ids, in queue order. A read. */
  window(limit: number): string[] {
    return this.windowExcluding(limit);
  }

  /*
  FNXC:HoldReleaseRetainedPosition 2026-12-07-12:39 (RUFU-1296 Step 2):
  Retention without this would be a regression with a better badge: a paused member that stays in the queue
  also stays in the head window, occupies one of `MAX_ROTATED_DEFERRED_IDS` slots, and is `continue`d past by
  the loop — so the pass spends reach a waiting card could use. Excluding on the WAY OUT (rather than slicing
  the window and filtering its result) is what keeps both invariants at once: the returned list is at most
  `limit` cards the pass can evaluate, never a shorter run and never a wider one.
  */
  /** `window(limit)` with these ids stepped over: they keep their queue position but claim no slot. */
  windowExcluding(limit: number, excludeTaskIds?: ReadonlySet<string>): string[] {
    if (!(limit > 0) || this.#entries.size === 0) return [];
    const cap = Math.floor(limit);
    const out: string[] = [];
    for (const id of this.#entries.keys()) {
      if (out.length >= cap) break;
      if (excludeTaskIds?.has(id)) continue;
      out.push(id);
    }
    return out;
  }

  /**
   * Remove every card this pass examined and report what each one had been waiting for. Zero removed is
   * the shape of a pass that truncated in the preamble or spent its whole budget on another partition,
   * and the caller prints that zero rather than omitting the field.
   */
  consume(evaluatedTaskIds: ReadonlySet<string>): ReleaseQueueEntry[] {
    if (this.#entries.size === 0 || evaluatedTaskIds.size === 0) return [];
    const drained: ReleaseQueueEntry[] = [];
    for (const id of [...this.#entries.keys()]) {
      if (!evaluatedTaskIds.has(id)) continue;
      const entry = this.#entries.get(id);
      this.#entries.delete(id);
      if (entry) drained.push(entry);
    }
    return drained;
  }

  /*
  FNXC:HoldReleaseFairWindow 2026-11-24-13:05 (RUFU-1064 Code Review, held-card exclusion):
  The `exemptTaskIds` clause keeps the counter's stated meaning. The field documents itself as "passes this
  pass ended WITHOUT evaluating the card", and one arm breaks that equivalence: the dependency release arm
  pushes `{ reason: "sweep-budget-exhausted" }` onto `result.held` and breaks the loop WITHOUT recording the
  card as evaluated, because it ran out of budget mid-evaluation. That card is therefore a queue member the
  pass did look at and did issue a verdict about, and aging it turned a refused card into a supposedly
  never-examined one — AC2 inverted, where a real refusal manufactures the sentence that says no gate
  refused it. Exempting the pass's own `held` ids makes the counter mean what it says in both halves:
  the wait line below cannot select it, and the retraction half cannot later report a wait that never was.
  */
  /**
   * Age every card still standing here by one truncated pass, except the ids in `exemptTaskIds` — the cards
   * this pass reported a hold verdict on, which were examined even where the budget cut their evaluation
   * short. Call BEFORE enqueueing this pass's deferrals.
   */
  deferRemaining(exemptTaskIds?: ReadonlySet<string>): void {
    for (const entry of this.#entries.values()) {
      if (exemptTaskIds?.has(entry.taskId)) continue;
      entry.passesWithoutEvaluation += 1;
    }
  }

  /**
   * Append the ids this pass did not evaluate, in the order the pass saw them, skipping ids already
   * queued. Returns how many ids the capacity ceiling refused — the number the replaced `.slice(0, 500)`
   * lost without saying so.
   */
  enqueue(taskIds: Iterable<string>, firstDeferredPassCount = 1): number {
    let refused = 0;
    for (const id of taskIds) {
      if (this.#entries.has(id)) continue;
      if (this.#entries.size >= this.capacity) {
        refused += 1;
        continue;
      }
      this.#entries.set(id, { taskId: id, passesWithoutEvaluation: firstDeferredPassCount });
    }
    return refused;
  }

  /** Cards that have stood unevaluated for at least `passes` truncated passes, longest-waiting first. */
  waitingAtLeast(passes: number, limit: number): ReleaseQueueEntry[] {
    if (this.#entries.size === 0 || !(limit > 0)) return [];
    // Longest-waiting first, queue order as the tie-break: a cap has to choose somebody, and it must
    // never be the card that has waited longest that loses its turn to speak.
    const waiting = [...this.#entries.values()]
      .filter((entry) => entry.passesWithoutEvaluation >= passes)
      .sort((left, right) => right.passesWithoutEvaluation - left.passesWithoutEvaluation);
    return waiting.slice(0, Math.floor(limit));
  }

  /*
  FNXC:HoldReleaseFairWindow 2026-11-24-06:20 (RUFU-1064 Code Review P0):
  The announcement selector, distinct from `waitingAtLeast` by exactly one clause — a card that already
  spoke in THIS window is not presented again. That clause is what makes the accepted-write cap a walk
  instead of a wall: `waitingAtLeast` + a cap charged to attempts reaches position 20 and stops there
  forever on a queue that is not advancing, because the same head cards answer "already written" and each
  suppression eats a slot the tail needed. Selecting on the marker first means every pass spends its cap on
  cards that have never been heard from, so a queue of any size is walked in ceil(size / cap) passes.

  Positions come from the same single walk, in insertion order, so nothing downstream has to search the
  queue for a card it is holding (`indexOf` per notice was O(queue) per notice, i.e. quadratic on every
  truncated pass at 5000-deep) — and only the returned notices get a position computed at all.
  */
  /*
  FNXC:HoldReleaseFairWindow 2026-11-24-13:05 (RUFU-1064 Code Review, held-card exclusion):
  `excludeTaskIds` is the second half of the same fact, applied where the sentence is chosen rather than
  where it is counted: the qualification PROMPT Step 3 pins is "absent from `evaluatedTaskIds` AND absent
  from `result.held`", and a queue member can be absent from the first while sitting in the second. The
  exclusion is taken inside the walk and not as a filter over its result, so a refused head card cannot
  consume one of the `limit` slots the waiting tail needs.
  */
  waitingToAnnounce(
    passes: number,
    bucket: number,
    limit: number,
    excludeTaskIds?: ReadonlySet<string>,
  ): ReleaseQueueNotice[] {
    if (this.#entries.size === 0 || !(limit > 0)) return [];
    const waiting: ReleaseQueueNotice[] = [];
    let position = 0;
    for (const entry of this.#entries.values()) {
      position += 1;
      if (entry.passesWithoutEvaluation < passes) continue;
      if (entry.lastAnnouncedBucket === bucket) continue;
      if (excludeTaskIds?.has(entry.taskId)) continue;
      waiting.push({ ...entry, queuePosition: position });
    }
    waiting.sort((left, right) => right.passesWithoutEvaluation - left.passesWithoutEvaluation);
    return waiting.slice(0, Math.floor(limit));
  }

  /**
   * Record the announce window a card was ACCEPTED into, so the next pass in the same window stops paying
   * a round-trip for it. Call only with the ids the store actually wrote: marking a suppressed or failed
   * write is what the reviewer's P0 named, and it silently mutes a card for a whole window.
   */
  markAnnounced(taskIds: Iterable<string>, bucket: number): number {
    let marked = 0;
    for (const id of taskIds) {
      const entry = this.#entries.get(id);
      if (!entry) continue;
      entry.lastAnnouncedBucket = bucket;
      marked += 1;
    }
    return marked;
  }

  /*
  FNXC:HoldReleaseFairnessCoverage 2026-12-07-11:20 (RUFU-1296 Step 2):
  This used to be documented as "what a pass that finished inside its budget owes". It is not: a full pass
  reaches every CARD, but a queue member it skipped before its IR read (paused, backed off, premise-parked)
  was never examined, and wiping it discarded an aged position the pass had not earned the right to erase.
  The in-budget commit path now takes the narrower pair the pass can justify — `consume` for ids it examined,
  `prune` for ids that are no longer candidates — so `clear()` is left for the unconditional test reset only.
  */
  /** Empty the queue unconditionally. The test reset; a production pass advances it, never wipes it. */
  clear(): number {
    const size = this.#entries.size;
    this.#entries.clear();
    return size;
  }
}

/*
FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 1):
One queue per sweep project key — the same key the rotation window used, so RUFU-756's attribution and
the per-project contention semantics of `sweepProjectKey` are unchanged. Process-local by RUFU-704's
reasoning: it is rebuilt from the next truncation, never restored from durable state, and nothing in
this file may be described as surviving a restart.
*/
const releaseQueuesByProject = new Map<string, ReleaseQueue>();

/** The queue for one sweep key, created on first use. */
export function releaseQueueFor(projectKey: string): ReleaseQueue {
  let queue = releaseQueuesByProject.get(projectKey);
  if (!queue) {
    queue = new ReleaseQueue();
    releaseQueuesByProject.set(projectKey, queue);
  }
  return queue;
}

/**
 * Drop every queue. Called from `resetHoldReleaseInstrumentation()`, which 11 suites invoke between
 * files: a queue that outlived the reset would hand one file's deferred ids to another file's board and
 * make a rotation assertion true for a card the pass never looked at.
 */
export function resetReleaseQueues(): void {
  releaseQueuesByProject.clear();
}
