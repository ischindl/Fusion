/*
FNXC:BoardHealthVerdict 2026-12-01-03:23 (RUFU-578):
The board-health read answered `OK` for a board that completed NOTHING in the window while answering
`STUCK` for a less idle one. Three consecutive runs of the same read-only check, same code, same
thresholds, printed: moves/30m=2 → STUCK, moves/30m=1 → STUCK, moves/30m=0 → **OK** — on a receipt
carrying red_in_review=16, zombie_reviews=16, stall_parked=26 and live_exec=3. Severity therefore
DECREASED as movement decreased, and the maximum stall signal (nothing moved at all) produced the good
verdict. That read was produced by a model following a stored automation prompt, which is why this
module exists: the verdict is now a deterministic function of an explicit snapshot, and it has
programmatic consumers (a CLI exit code and a pi tool result) instead of being prose a model writes
down.

Three requirements are encoded here and each has a test that would fail without it:

1. **Absence must not read as safety.** Every floor is `number | null` (`null` = not measured), and an
   unmeasured floor SUPPRESSES the good verdict — it can never fall through to `BOARD MOVING`. A floor
   that was never computed is the exact shape that reads as healthy. The zero-movement case is the same
   trap one level earlier: a movement floor of `0` read back from a truncated page or from a
   window-filter that excluded its own window is indistinguishable from a genuinely idle board, so the
   collector reports it `null` (see `board-health-reporter.ts`), not `0`.

2. **Zero movement on a board with live work is a breach, and the strongest one.** The reported
   inversion is fixed at the movement floor itself, not by a threshold that can be nudged back: the
   floor is exported (`MOVEMENT_FLOOR`) and the effective bound is `Math.max(1, MOVEMENT_FLOOR)`, so a
   threshold edit to 0 or a negative number cannot re-admit the good verdict for a board that recorded
   no moves. Movement above the floor satisfies THAT floor only — it never earns the good verdict by
   itself, because red-in-review or a stall-parked card each force `ACTION DUE` while the board moves.

3. **The two meanings that used to share the word `OK` get two names.** `BOARD MOVING` means the work
   is flowing: every floor measured, none breached, and movement actually happened. `BOARD QUIET` means
   there was nothing here to wedge: the non-terminal board is empty, so no floor CAN breach — which is
   explicitly NOT a health claim, and an operator who reads it as "the board is fine" is reading the
   wrong word. `BOARD UNKNOWN` says a floor was not checked and names which. `ACTION DUE` says a floor
   breached. `verdictRank` makes the severity order assertable rather than implied, which is how the
   monotonicity property (severity non-decreasing as movement decreases) is pinned in a test instead of
   being a reviewer's judgement call.
*/

/** One half-hour window: the shape the reported receipt was taken over. */
export const BOARD_HEALTH_DEFAULT_WINDOW_MS = 30 * 60_000;

/**
 * Moves required inside the window for the movement floor to be satisfied on a non-empty board.
 *
 * Exported so a threshold edit is one line and the test cites the constant rather than a magic number.
 * `effectiveMovementFloor` clamps it to a minimum of 1 — see the header note on why a zero bound must
 * not be expressible.
 */
export const MOVEMENT_FLOOR = 1;

/** Review-role cards past their merge door before any remediation runs. */
export const REVIEW_QUEUE_FLOOR = 10;

/*
FNXC:BoardHealthSubjects 2026-12-15-00:58 (RUFU-1338):
The only surface that says ACTION DUE used to answer the count WITHOUT the subject: `red_in_review=3
BREACH` and `stall_parked=353 BREACH` carried no card id anywhere, and no agent read could name which
cards made up the breach (ids structurally did not exist in the snapshot, they were not merely elided at
render). The collector now supplies the ids it already measured, and the authority prints up to this cap
of them per breached floor plus an explicit remainder, so a bounded handful names the breach without the
whole board ever being pushed into one text block (the cap is RUFU-803's size budget).
*/
export const BOARD_HEALTH_SUBJECT_CAP = 5;

/** Closed vocabulary of verdicts. Consumers branch on this, never on the evidence text. */
export type BoardHealthVerdict =
  /** A floor breached. The only verdict that says "a person must do something". */
  | "ACTION DUE"
  /** The non-terminal board is empty: nothing here can breach, and this is NOT a claim of health. */
  | "BOARD QUIET"
  /** The only good verdict: every floor measured, none breached, and movement actually happened. */
  | "BOARD MOVING"
  /** A floor could not be measured. Suppresses the good verdict and names what was not checked. */
  | "BOARD UNKNOWN";

/** The floors the verdict is computed from. Each is one line on the printed receipt. */
export type BoardHealthFloorId =
  | "movement"
  | "reviewDepth"
  | "redInReview"
  | "stallParked"
  | "liveExecuting";

/** Why a floor carries `null`. A closed enum so a receipt can name the cause without free text. */
export type BoardHealthUnknownCode =
  /** The underlying read threw. */
  | "read-failed"
  /** The read was truncated, so part of the window or lane was never observed. */
  | "read-truncated"
  /** The fetched page did not reach back past the window start, so the window is unobserved. */
  | "window-uncovered"
  /** The lane-role vocabulary degraded, so no lane-derived count can be trusted. */
  | "lane-vocabulary-degraded"
  /** The store surface needed for this floor does not exist on this build. */
  | "authority-unavailable";

/** The inputs the evaluator reads. Every floor is `number | null`; `null` was never measured. */
export interface BoardHealthSnapshot {
  /** Window the movement floor was measured over. */
  windowMs: number;
  /** Column moves recorded inside `windowMs`. */
  movement: number | null;
  /** Cards sitting in a review-role column. */
  reviewDepth: number | null;
  /** Review-role cards the merge authority refuses: the same predicate a merge door honours. */
  redInReview: number | null;
  /** Non-terminal cards carrying a derived stall reason. */
  stallParked: number | null;
  /** Cards in an execution-role column. */
  liveExecuting: number | null;
  /** Live (non-terminal) cards on the board. `0` is what makes the verdict `BOARD QUIET`. */
  nonTerminalCards: number | null;
  /** Per-floor reasons for a `null` floor. A floor that is `null` with no entry stays unnamed. */
  unknowns?: Partial<Record<BoardHealthFloorId, BoardHealthUnknownCode>>;
  /**
   * The observable damage a degraded lane vocabulary causes: a live card standing in a column NO
   * resolved role set can see. Named on the receipt rather than silently counted out of the totals.
   */
  laneVocabularyDegraded?: boolean;
  /** Live cards whose column lies outside every resolved role set (review ∪ execution ∪ terminal). */
  unownedLiveCards?: number | null;
  /*
  FNXC:BoardHealthSubjects 2026-12-15-00:58 (RUFU-1338):
  The ids the collector measured, supplied ONLY for floors it actually measured. A floor whose read
  failed or whose vocabulary degraded must NOT carry ids here: naming cards a read could not measure is
  the plausible-number lie this module exists to remove. Absent entries mean "no names supplied", which
  the authority treats as no names — never as an empty list it must print.
  */
  breachSubjects?: Partial<Record<BoardHealthFloorId, readonly string[]>>;
}

/** One floor's printed evidence line plus its machine-readable state. */
export interface BoardHealthFloorReport {
  floor: BoardHealthFloorId;
  /** The key an operator's own receipt uses, e.g. `moves/30m`. */
  label: string;
  value: number | null;
  breach: boolean;
  /** Set when the floor was not measured. */
  unknown?: BoardHealthUnknownCode;
  /*
  FNXC:BoardHealthSubjects 2026-12-15-00:58 (RUFU-1338):
  The supplied card ids behind a breach, capped at `BOARD_HEALTH_SUBJECT_CAP`. `[]` unless the floor
  breached AND the collector supplied ids for a measured floor; `subjectsOmitted` counts the supplied
  ids beyond the cap so the remainder is explicit, never silently dropped.
  */
  subjectIds: string[];
  /** Ids beyond `BOARD_HEALTH_SUBJECT_CAP`; `0` when none were omitted. */
  subjectsOmitted: number;
  line: string;
}

export interface BoardHealthAssessment {
  verdict: BoardHealthVerdict;
  /** Severity order the tests assert monotonicity against. Higher is worse. */
  rank: number;
  /** The extent the movement floor was measured over, carried for machine consumers. */
  windowMs: number;
  /** Floors that breached, in receipt order. */
  breachedFloors: BoardHealthFloorId[];
  /** Floors that were not measured, in receipt order. */
  notChecked: BoardHealthFloorId[];
  /** One line per floor, in receipt order — the receipt an operator reads. */
  floors: BoardHealthFloorReport[];
  /** The verdict plus the movement count, in the operator's own receipt shape. */
  headline: string;
  /** Extra lines the verdict depends on but no floor carries (lane ownership damage). */
  notes: string[];
}

/** Severity order. Kept as a table so the rank helper and the test cite one source. */
const VERDICT_RANK: Record<BoardHealthVerdict, number> = {
  "BOARD MOVING": 0,
  "BOARD QUIET": 1,
  "BOARD UNKNOWN": 2,
  "ACTION DUE": 3,
};

/** Higher is worse. Exported so a test asserts monotonicity over numbers, not over word order. */
export function verdictRank(verdict: BoardHealthVerdict): number {
  return VERDICT_RANK[verdict];
}

/** The movement bound actually applied: never below 1, so "zero moves" can never satisfy the floor. */
export function effectiveMovementFloor(): number {
  return Math.max(1, MOVEMENT_FLOOR);
}

const FLOOR_ORDER: readonly BoardHealthFloorId[] = [
  "movement",
  "reviewDepth",
  "redInReview",
  "stallParked",
  "liveExecuting",
];

/** The operator's own receipt keys, so the new read reads like the check it replaces. */
const FLOOR_LABELS: Record<BoardHealthFloorId, string> = {
  movement: "moves/30m",
  reviewDepth: "review_depth",
  redInReview: "red_in_review",
  stallParked: "stall_parked",
  liveExecuting: "live_exec",
};

/** Label with the window spelled from the measurement's own extent, e.g. `moves/60m`. */
function floorLabel(floor: BoardHealthFloorId, windowMs: number): string {
  if (floor !== "movement") return FLOOR_LABELS[floor];
  const minutes = Math.max(1, Math.round(windowMs / 60_000));
  return `moves/${minutes}m`;
}

/*
FNXC:BoardHealthVerdict 2026-12-01-03:23 (RUFU-578):
A floor counts only when it was actually measured. `null` is never coerced to `0`, because `0` is a
plausible-looking number and the reported incident was exactly a plausible-looking number that had no
measurement behind it. A negative count is treated the same way: it is a broken read, not a low one.
*/
/** A floor is a measurement only when it is a finite non-negative number; anything else is unmeasured. */
function measured(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The deterministic board-health authority: a pure function over an explicit snapshot.
 *
 * The decision ladder is ordered so the loudest signal wins and an unmeasured floor can never be
 * mistaken for a satisfied one:
 * 1. a breached floor → `ACTION DUE` (red-in-review or a stall-parked card each force this ALONE, even
 *    while the board is moving — the reported receipt had both non-zero while it also reported OK);
 * 2. otherwise an unmeasured floor or degraded lane vocabulary → `BOARD UNKNOWN`;
 * 3. otherwise an empty non-terminal board → `BOARD QUIET` (floors vacuously satisfied, no health claim);
 * 4. otherwise → `BOARD MOVING`, reachable only with every floor measured and movement above the floor.
 */
export function evaluateBoardHealth(snapshot: BoardHealthSnapshot): BoardHealthAssessment {
  const windowMs = Number.isFinite(snapshot.windowMs) && snapshot.windowMs > 0
    ? snapshot.windowMs
    : BOARD_HEALTH_DEFAULT_WINDOW_MS;

  const movement = measured(snapshot.movement);
  const reviewDepth = measured(snapshot.reviewDepth);
  const redInReview = measured(snapshot.redInReview);
  const stallParked = measured(snapshot.stallParked);
  const liveExecuting = measured(snapshot.liveExecuting);
  const nonTerminalCards = measured(snapshot.nonTerminalCards);

  /*
  The board's emptiness is itself a floor. An unmeasured card count means "we do not know whether there
  is anything here to wedge", which is the unknown verdict, never the quiet one — otherwise a failed
  board read would answer the reassuring word.
  */
  const boardIsEmpty = nonTerminalCards === 0;

  const breaches: Partial<Record<BoardHealthFloorId, boolean>> = {};
  const unknowns: Partial<Record<BoardHealthFloorId, BoardHealthUnknownCode>> = {
    ...(snapshot.unknowns ?? {}),
  };

  const markUnknown = (floor: BoardHealthFloorId, value: number | null): number | null => {
    if (value === null && !unknowns[floor]) unknowns[floor] = "read-failed";
    return value;
  };

  markUnknown("movement", movement);
  markUnknown("reviewDepth", reviewDepth);
  markUnknown("redInReview", redInReview);
  markUnknown("stallParked", stallParked);
  markUnknown("liveExecuting", liveExecuting);

  /*
  FNXC:BoardHealthVerdict 2026-12-01-03:23 (RUFU-578): the inversion fix.
  Zero movement on a board that still holds live work is a breach. On an EMPTY board nothing moved
  either, and that is not stuck — it is quiet — so the breach is gated on the card count, never on the
  movement value alone.
  */
  if (movement !== null && nonTerminalCards !== null && !boardIsEmpty) {
    breaches.movement = movement < effectiveMovementFloor();
  }
  if (reviewDepth !== null) breaches.reviewDepth = reviewDepth >= REVIEW_QUEUE_FLOOR;
  if (redInReview !== null) breaches.redInReview = redInReview > 0;
  if (stallParked !== null) breaches.stallParked = stallParked > 0;
  /*
  FNXC:BoardHealthVerdict 2026-12-01-03:23 (RUFU-578):
  The executing-card count is a floor that must be MEASURED, and it is deliberately not a floor that
  can BREACH. A board can legitimately hold zero cards in an execution lane (everything is in review,
  or the board is waiting on a human) and a count of 0 says nothing about whether work is wedged, so
  inventing a breach there would manufacture the false alarms that make an overnight alert unread. Its
  force is the weaker and honest one: an unmeasured `live_exec` suppresses `BOARD MOVING` just as any
  other unmeasured floor does, so the number can never go missing on the way to a good verdict.
  */

  const breachedFloors = FLOOR_ORDER.filter((floor) => breaches[floor] === true);
  const notChecked = FLOOR_ORDER.filter((floor) => {
    if (unknowns[floor]) return true;
    /* The movement floor reads as unchecked when the card count it must be gated on is itself unknown. */
    return floor === "movement" && nonTerminalCards === null && movement !== null;
  });

  const lanesDegraded = snapshot.laneVocabularyDegraded === true;
  const unownedLiveCards = measured(snapshot.unownedLiveCards);

  let verdict: BoardHealthVerdict;
  if (breachedFloors.length > 0) {
    verdict = "ACTION DUE";
  } else if (notChecked.length > 0 || lanesDegraded || nonTerminalCards === null) {
    /*
    FNXC:BoardHealthVerdict 2026-12-01-03:30 (RUFU-578):
    The live-card count is gated alongside the floors even though it is not one of them. Without it,
    a snapshot whose every floor happened to be measured but whose board read failed would fall through
    to the good verdict — the exact shape where "we could not see the board" prints as "the board is
    fine", which is this card's defect wearing a different hat.
    */
    verdict = "BOARD UNKNOWN";
  } else if (boardIsEmpty) {
    verdict = "BOARD QUIET";
  } else {
    verdict = "BOARD MOVING";
  }

  /*
  FNXC:BoardHealthSubjects 2026-12-15-00:58 (RUFU-1338):
  A supplied id list is consulted for a floor ONLY when that floor breached AND its value is a
  measurement. A non-breached or unmeasured floor renders exactly as it does today: no brackets, no
  `[]`, and an unmeasured floor with supplied ids still says NOT CHECKED with no names. The remainder
  is printed only when positive (`+N more`), so a bounded cap never hides the size of the breach.
  */
  const floors: BoardHealthFloorReport[] = FLOOR_ORDER.map((floor) => {
    const value = { movement, reviewDepth, redInReview, stallParked, liveExecuting }[floor];
    const label = floorLabel(floor, windowMs);
    const breach = breaches[floor] === true;
    const unknown = value === null ? unknowns[floor] : undefined;
    const state = breach
      ? "BREACH"
      : unknown
        ? `NOT CHECKED (${unknown})`
        : "ok";
    const supplied = breach && value !== null ? snapshot.breachSubjects?.[floor] : undefined;
    const subjectIds = supplied ? Array.from(supplied).slice(0, BOARD_HEALTH_SUBJECT_CAP) : [];
    const subjectsOmitted = supplied ? Math.max(0, supplied.length - subjectIds.length) : 0;
    const subjectsSuffix = subjectIds.length > 0
      ? ` [${subjectIds.join(", ")}${subjectsOmitted > 0 ? ` +${subjectsOmitted} more` : ""}]`
      : "";
    return {
      floor,
      label,
      value,
      breach,
      unknown,
      subjectIds,
      subjectsOmitted,
      line: `${label}=${value === null ? "unmeasured" : value} ${state}${subjectsSuffix}`,
    };
  });

  const notes: string[] = [];
  if (nonTerminalCards === null) {
    notes.push("non_terminal not measured, so an empty board cannot be claimed");
  }
  if (lanesDegraded) {
    notes.push(
      unownedLiveCards === null
        ? "lane vocabulary degraded: lane counts unmeasured, ownership damage unmeasured"
        : `lane vocabulary degraded: ${unownedLiveCards} live card(s) sit in a column no resolved role set owns`,
    );
  }
  for (const floor of notChecked) {
    if (lanesDegraded && floor !== "movement") continue;
    const cause = unknowns[floor];
    notes.push(`${floorLabel(floor, windowMs)} not checked${cause ? ` (${cause})` : ""}`);
  }

  const minutes = Math.max(1, Math.round(windowMs / 60_000));
  const movementText = movement === null ? "unmeasured" : String(movement);
  const headline = `${verdict} | moves/${minutes}m=${movementText} non_terminal=${
    nonTerminalCards === null ? "unmeasured" : nonTerminalCards
  }`;

  return {
    verdict,
    rank: verdictRank(verdict),
    /*
    The window the movement floor was measured over, carried out so a machine consumer (`--json`, the pi
    tool) does not have to parse it back out of the headline it is printed in.
    */
    windowMs,
    breachedFloors,
    notChecked,
    floors,
    headline,
    notes,
  };
}

/** Convenience for consumers that only need the receipt: headline, one line per floor, then notes. */
export function renderBoardHealthReceipt(assessment: BoardHealthAssessment): string[] {
  return [
    assessment.headline,
    ...assessment.floors.map((floor) => floor.line),
    ...assessment.notes,
  ];
}

/*
FNXC:BoardHealthVerdict 2026-12-01-03:23 (RUFU-578):
The window filter lives with the verdict so the collector cannot grow its own version of it. Two rules
are load-bearing and both are cheap to get wrong:
- the window is `[now - windowMs, now]` CLOSED at both ends, because the reported receipt was taken
  over "the last half hour" and an exclusive bound silently drops the boundary move;
- a row timestamped in the FUTURE is not a move. A skewed clock on any host that writes activity rows
  would otherwise buy the good verdict for a board that did nothing, which is the same class of defect
  this card was filed for: a number that reads healthy with no measurement behind it.
Unparseable timestamps are skipped rather than guessed, and skipped rows are visible to the caller as a
smaller count only if they were inside the window, so a collector that needs a truncation check must
inspect its own page (it does — see `board-health-reporter.ts`).
*/
export interface BoardHealthWindowRow {
  timestamp: string;
}

/** Count move rows whose timestamp falls inside `[nowMs - windowMs, nowMs]`. */
export function countWindowMoves(
  rows: ReadonlyArray<BoardHealthWindowRow>,
  nowMs: number,
  windowMs: number = BOARD_HEALTH_DEFAULT_WINDOW_MS,
): number {
  const windowStart = nowMs - windowMs;
  let count = 0;
  for (const row of rows) {
    const at = Date.parse(row.timestamp);
    if (!Number.isFinite(at)) continue;
    if (at < windowStart || at > nowMs) continue;
    count += 1;
  }
  return count;
}

