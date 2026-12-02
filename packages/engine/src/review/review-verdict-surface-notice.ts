/**
 * FNXC:ReviewVerdictSurface 2026-11-28-07:05 (RUFU-1243):
 * MAKES A WITHHELD VERDICT SURFACE ANSWERABLE: one bounded History line plus one bounded run-audit row,
 * naming the withheld class and the lane that owns the row.
 *
 * Before this, a withheld surface was indistinguishable from a wake that never needed one. RUFU-657's
 * owed-verdict class produced 26 recorded wakes on 2026-11-27 whose only durable trace was a task document
 * plus a free-text History line an agent wrote about itself: no row said WHY the tool was missing, so the
 * three-attempt park at `DEFAULT_REVIEW_MAX_ATTEMPTS = 3` could not be attributed to a cause at all. The
 * standing rule this services (AGENTS RUFU-466, "a refusal class must have an owner, and the doc must match
 * the code") has a second half this closes: a refusal nobody can read is functionally ownerless even when a
 * module names an owner internally, because no board surface can read run-audit — so the class reaches the
 * operator through the card's History, and the audit row is what makes it countable per class.
 *
 * Three rules hold it down:
 * 1. SILENT BY CONTRACT stays silent. A card whose own plan excluded code review, one declaring `No commits
 *    expected`, and a wake that cannot read the card announce NOTHING (AC4). Turning a designed non-gate
 *    into noise would train an operator to ignore the line that matters, and the intake's own exemplar
 *    (RUFU-1015) proves the exclusion cannot be re-derived from a review-level NUMBER.
 * 2. Only a genuine review wake narrates. The reviewer-run ledger is the strongest signal — the dispatch
 *    authority that consumes `hasRecordedCodeReviewVerdict` opens a row exactly when it wakes a reviewer,
 *    and that live row also proves the card passed the dispatch sweep's other gates (implementation done,
 *    budget unspent), which this seam cannot see. Absent a ledger row, the fallback is EVERY conjunct the
 *    shipped `isReviewWakeCandidate` asks, including its review-CLASS-LANE one, which needs the card's own
 *    workflow and is therefore the only store read this path makes. Without either signal, a heartbeat that
 *    merely holds a bound card would announce on every poll — and the announcement is a sentence about
 *    review, so an executor wake bound to a `todo` card would write a factually false claim onto a card
 *    that has never been in review (see the remediation block on `readReviewWakeAttempt`).
 * 3. One write per episode window. `logEntryOnce` is the dedupe authority at the shipped
 *    `WEDGE_RENOTIFY_COOLDOWN_MS` floor, the key carries no growing counter, and the audit row follows only
 *    when the History write actually appended. RUFU-1028 measured what an unbounded best-effort notice costs
 *    — a log sink that never settled hung the writer that observed it — so the write runs under its own
 *    wall-clock bound and an unanswerable sink simply means "not announced".
 */
import {
  WEDGE_RENOTIFY_COOLDOWN_MS,
  findLiveReviewerRunForTask,
  hasRecordedCodeReviewVerdict,
  isCodeReviewExcluded,
  type Task,
  type TaskStore,
} from "@fusion/core";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";
import { hasReviewableWork, resolveWakeReviewCandidacyContext } from "../agents/wake-bind.js";
import {
  REVIEW_VERDICT_SURFACE_SILENT_CODES,
  type ReviewVerdictSurfaceDecision,
} from "./review-verdict-surface.js";

/**
 * Wall-clock ceiling on the one best-effort History write, mirroring `PARK_ANNOUNCEMENT_BOUND_MS` in
 * `executor/execution-rearm.ts`. Tool assembly awaits this call, so an unbounded await would put a dead log
 * sink on the heartbeat critical path.
 */
const WITHHELD_SURFACE_ANNOUNCEMENT_BOUND_MS = 2_000;

/** What the narration pass decided, so a caller and a test can tell silence-by-contract from silence-by-failure. */
export type WithheldVerdictSurfaceNotice =
  | { narrated: false; reason: "writable" | "silent-by-contract" | "not-a-review-wake" | "write-refused" }
  | {
      narrated: true;
      code: ReviewVerdictSurfaceDecision["code"];
      owner: ReviewVerdictSurfaceDecision["owner"];
      dedupeKey: string;
      /** The dispatch attempt this refusal is charged to, or null when no live ledger row proved one. */
      attemptRound: number | null;
    };

/**
 * Pure: whether this withheld class must speak. Silent-by-contract is a NAMED LIST in the classifier module,
 * never a negation here, so a newly-added class defaults to narrated — the RUFU-351 suppression discipline.
 */
export function narratesWithheldVerdictSurface(decision: ReviewVerdictSurfaceDecision): boolean {
  return !decision.writable && !REVIEW_VERDICT_SURFACE_SILENT_CODES.includes(decision.code);
}

/** Pure: the History sentence. It names the class and the owning lane and prescribes no repair command. */
export function withheldVerdictSurfaceHistoryLine(decision: ReviewVerdictSurfaceDecision): string {
  return (
    `Code Review verdict surface withheld from this wake: ${decision.code}. `
    + `The gate row is owned by ${decision.owner}, so this card stays in review with no verdict recorded by this lane.`
  );
}

/*
FNXC:ReviewVerdictSurface 2026-11-28-07:19 (RUFU-1243):
The DISPATCH side's copy of the same fact. `ReviewDispatchSweep` burns `DEFAULT_REVIEW_MAX_ATTEMPTS = 3`
attempts on a card whose gate a woken reviewer cannot answer, and until now the terminal `parked` line said
only `attempts=3 — no reviewer work dispatched`: the total was countable, the CAUSE was not, so the park read
as "the reviewer never showed up" even when every wake had been refused the tool. This sentence is what makes
the third-attempt park attributable to the class that consumed the attempts. It is authored here, next to the
wake-side sentence, so the two can never disagree about what a withheld class is called — the same one-module
rule that put the candidacy question in `review-verdict-surface.ts`. Like the wake-side line it names a class
and a lane and prescribes no repair command, because an agent-facing line pointing at an action nobody in the
lane can perform is how a card loops (RUFU-540).
*/
export function withheldVerdictSurfaceParkLine(taskId: string, decision: ReviewVerdictSurfaceDecision): string {
  return (
    `Review attempts for ${taskId} are spent and no Code Review verdict was recorded: the verdict surface was `
    + `withheld from every wake (${decision.code}), and that gate row is owned by ${decision.owner}. `
    + `The attempts were not lost to an unavailable reviewer.`
  );
}

/**
 * The durable dedupe key: `(card, class, reviewer)` and nothing that grows. A key carrying a counter would
 * make every wake a first sighting (RUFU-442's measured failure), and a key omitting the class would let a
 * card whose state moved erase the notice about the state it used to be in.
 */
export function withheldVerdictSurfaceDedupeKey(
  taskId: string,
  decision: ReviewVerdictSurfaceDecision,
  reviewerAgentId: string,
): string {
  return `review-verdict-surface-withheld:${taskId}:${decision.code}:${reviewerAgentId}`;
}

/** What the reviewer-run ledger answers: the attempt the DISPATCH authority opened, if any is readable. */
type LiveRunProbe = (store: TaskStore, taskId: string) => Promise<{ reviewerAgentId: string; reworkRound?: number } | null>;

/**
 * What the card's OWN workflow answers about its lane. `resolveWakeReviewCandidacyContext` is the shipped
 * resolver the wake-bind candidacy uses, so the narration and the wake decline cannot disagree about which
 * lanes are review-class; it is injectable for the same reason `liveRunProbe` is — a unit test owns the lane
 * vocabulary rather than a database, and a card fixture parked in another lane is a real fixture, not a mock
 * of a decision.
 */
type ReviewLaneProbe = typeof resolveWakeReviewCandidacyContext;

/**
 * The wake's review-attempt facts. `attemptRound` is the ledger's own `reworkRound`, i.e. the attempt number
 * the dispatch sweep charged for this wake; `fromLedger` distinguishes a round READ from the ledger from a
 * wake qualified by the row-only fallback, whose round is honestly unknown rather than zero.
 */
export interface ReviewWakeAttempt {
  reviewWake: boolean;
  attemptRound: number | null;
  fromLedger: boolean;
}

/**
 * Is THIS wake a review wake, and WHICH attempt is being burned? Two signals, ordered by strength, both
 * fail-soft to "no".
 *
 * (a) A live reviewer-run row naming this reviewer on this card. The dispatch authority opens that row when
 *     it wakes a reviewer, so its presence is direct evidence that a reviewer was woken and never delivered a
 *     verdict — which, next to a withheld classification, IS the defect. It is also the only signal here that
 *     can see the dispatch sweep's other gates, and the only one carrying the attempt round. Because it names
 *     THIS agent as the woken reviewer, it needs no lane corroboration.
 * (b) No ledger row naming this agent: EVERY conjunct `isReviewWakeCandidate` asks, so the fallback and the
 *     wake decline cannot disagree about what a review wake is — the card did not exclude code review, it has
 *     reviewable work, no verdict is recorded yet, AND its `column` is a review-class lane of its own workflow.
 *
 * An unreadable ledger answers "no live row" and falls through to (b); it never announces on its own.
 */
/*
FNXC:ReviewVerdictSurface 2026-11-28-09:42 (RUFU-1243, code-review remediation):
THE LANE CONJUNCT IS NOT OPTIONAL, AND DROPPING IT WAS A P0. The first cut of signal (b) skipped the
review-class-lane test for cost — "this path runs on every task-scoped wake, so it does not pay for the IR
read" — and that reasoning was wrong twice over. `appendHeartbeatReviewVerdictTool` is called on EVERY
task-scoped heartbeat wake of EVERY durable lane, and the three remaining conjuncts (`!isCodeReviewExcluded`,
`hasReviewableWork`, `!hasRecordedCodeReviewVerdict`) are all TRUE of an ordinary implementation card whose
graph has not created its `code-review` row yet: such a card classifies as `gate-row-absent`, which is a
NARRATED class, so an executor or triage wake bound to a `todo`/`in-progress` card wrote "…this card stays in
review with no verdict recorded by this lane" onto a card that had never been in review, at up to four rows
per card per day against the capped `tasks.log`, and emitted `task:review-verdict-surface-withheld` rows whose
`agentId` named a non-reviewer lane — which would have made the row AC2 delivers answer "how many non-review
wakes happened" instead of "how many review surfaces were withheld". The cost argument collapses on
inspection: the lane read happens only AFTER the classifier has withheld, AFTER the class is judged narratable,
and AFTER signal (a) failed to settle the question — at most one selection read per announced withhold
episode, never one per wake. An unreadable or unresolvable lane vocabulary answers SILENT, the same fail-soft
the ledger read already performs, because a missing notice is a smaller error than a false one.
*/
export async function readReviewWakeAttempt(
  store: TaskStore,
  task: Task,
  reviewerAgentId: string,
  liveRunProbe: LiveRunProbe = findLiveReviewerRunForTask,
  laneProbe: ReviewLaneProbe = resolveWakeReviewCandidacyContext,
): Promise<ReviewWakeAttempt> {
  const notAWake: ReviewWakeAttempt = { reviewWake: false, attemptRound: null, fromLedger: false };
  try {
    const liveRun = await liveRunProbe(store, task.id);
    if (liveRun && liveRun.reviewerAgentId === reviewerAgentId) {
      return { reviewWake: true, attemptRound: liveRun.reworkRound ?? null, fromLedger: true };
    }
  } catch {
    /* No durable ledger (or an unreadable one): the row-only fallback decides, fail-soft to no announcement. */
  }
  if (isCodeReviewExcluded(task)) return notAWake;
  if (!hasReviewableWork(task)) return notAWake;
  // A recorded verdict means the review is answered; a withheld surface afterwards is not a defect.
  if (hasRecordedCodeReviewVerdict(task)) return notAWake;
  /*
  The lane test sits LAST because it is the only conjunct that costs a store read, and it is the conjunct that
  answers "was this card ever reviewable here". `resolvable: false` means the workflow behind the lane
  vocabulary is unknown (`not-workflow-aware` / `read-failed`) and fails soft to silence; a card resting in an
  implementation or intake lane is provably not owed a review-lane announcement.
  */
  const lanes = await laneProbe(store, task).catch(() => null);
  if (!lanes || !lanes.resolvable || !lanes.reviewColumns.has(task.column)) return notAWake;
  return { reviewWake: true, attemptRound: null, fromLedger: false };
}

/**
 * One bounded History line plus one bounded audit row. Never throws, never blocks the wake, and performs no
 * lifecycle action: no column move, no park release, and no touch of the reviewer-run ledger or its attempt
 * budget — RUFU-532 owns that budget and explicitly disclaims this surface.
 */
export async function recordWithheldReviewVerdictSurface(input: {
  store: TaskStore;
  task: Task;
  decision: ReviewVerdictSurfaceDecision;
  reviewerAgentId: string;
  runId?: string;
  liveRunProbe?: LiveRunProbe;
  laneProbe?: ReviewLaneProbe;
}): Promise<WithheldVerdictSurfaceNotice> {
  const { store, task, decision, reviewerAgentId } = input;
  if (decision.writable) return { narrated: false, reason: "writable" };
  if (!narratesWithheldVerdictSurface(decision)) return { narrated: false, reason: "silent-by-contract" };
  const wake = await readReviewWakeAttempt(store, task, reviewerAgentId, input.liveRunProbe, input.laneProbe);
  if (!wake.reviewWake) {
    return { narrated: false, reason: "not-a-review-wake" };
  }

  const dedupeKey = withheldVerdictSurfaceDedupeKey(task.id, decision, reviewerAgentId);
  const appended = await appendBoundedOnce(store, task.id, decision, dedupeKey);
  if (!appended) return { narrated: false, reason: "write-refused" };

  /*
  Provenance, ids and fixed enums only. The withheld class and the owning lane are closed vocabularies; the
  sentence an operator reads lives on the card, and no exclusion detail, review input, or error text enters a
  store that anything with query access can read.

  FNXC:ReviewVerdictSurface 2026-11-28-07:40 (RUFU-1243) - `attemptRound` is STEP 3's attribution. A burned
  attempt was previously countable only as a total: the ledger said an attempt closed unfinished and the park
  said the budget ran out, but nothing joined the two, so "why did attempts 1-3 produce no gate row?" had no
  answer. Naming the ledger's own `reworkRound` on the refusal makes each burned attempt attributable to the
  class that consumed it, WITHOUT this seam touching the budget, the park, or the ledger close - RUFU-532 owns
  that budget and explicitly disclaims this surface, and a second writer to the same counter is the drift that
  card exists to prevent. `attemptRound: null` is the honest absence: the wake qualified through the row-only
  fallback, or no live ledger row was readable. It is never guessed as 1, because a fabricated round would
  attribute a burn to an attempt that may not have happened.
  */
  await emitBoundedRunAudit(store, {
    taskId: task.id,
    agentId: reviewerAgentId,
    runId: input.runId ?? generateSyntheticRunId("review-verdict-surface", task.id),
    domain: "database",
    mutationType: "task:review-verdict-surface-withheld",
    target: task.id,
    metadata: {
      taskId: task.id,
      reviewerAgentId,
      withheldCode: decision.code,
      ownerCode: decision.owner,
      attemptRound: wake.attemptRound,
      attemptRoundSource: wake.fromLedger ? "reviewer-run-ledger" : "row-only-fallback",
    },
  });

  return { narrated: true, code: decision.code, owner: decision.owner, dedupeKey, attemptRound: wake.attemptRound };
}

/** The `logEntryOnce` write under its own bound; a missing seam or an unanswerable sink answers false. */
async function appendBoundedOnce(
  store: TaskStore,
  taskId: string,
  decision: ReviewVerdictSurfaceDecision,
  dedupeKey: string,
): Promise<boolean> {
  const once = (store as unknown as {
    logEntryOnce?: (id: string, opts: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => Promise<boolean>;
  }).logEntryOnce;
  if (typeof once !== "function") return false;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const attempt = Promise.resolve()
      .then(() => once.call(store, taskId, {
        action: withheldVerdictSurfaceHistoryLine(decision),
        outcome: `review-verdict-surface:${decision.code}`,
        dedupeKey,
        windowMs: WEDGE_RENOTIFY_COOLDOWN_MS,
      }))
      .then((written) => Boolean(written))
      .catch(() => false);
    const bound = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), WITHHELD_SURFACE_ANNOUNCEMENT_BOUND_MS);
      timer.unref?.();
    });
    return await Promise.race([attempt, bound]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

