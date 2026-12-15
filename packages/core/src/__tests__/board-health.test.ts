import { describe, expect, it } from "vitest";
import {
  BOARD_HEALTH_DEFAULT_WINDOW_MS,
  BOARD_HEALTH_SUBJECT_CAP,
  MOVEMENT_FLOOR,
  REVIEW_QUEUE_FLOOR,
  countWindowMoves,
  effectiveMovementFloor,
  evaluateBoardHealth,
  renderBoardHealthReceipt,
  verdictRank,
  type BoardHealthFloorId,
  type BoardHealthSnapshot,
  type BoardHealthVerdict,
} from "../tasks/board-health.js";

/*
FNXC:BoardHealthVerdict 2026-12-01-03:23 (RUFU-578):
THE mandated single test. The reported incident was three consecutive runs of the same read-only check,
same code, same thresholds, printing moves/30m=2 → STUCK, moves/30m=1 → STUCK, moves/30m=0 → **OK** on a
receipt carrying red_in_review=16, stall_parked=26 and live_exec=3 — severity fell as movement fell, and
the most-stuck board the operator could have was the only one that read green. One test over that exact
receipt at movement 2, 1 and 0, plus the two floors that were non-zero on it, is what makes a future
threshold edit re-invert the bottom of the range loudly instead of silently.

The fixture is the receipt, not a guess at one: `nonTerminalCards` is the one figure the printed line did
not carry, so it is stated explicitly here instead of being implied by a default — an empty board is a
different verdict on purpose, and a test that left it unset could not tell the two apart.
*/
const REPORTED_RECEIPT: Omit<BoardHealthSnapshot, "movement"> = {
  windowMs: BOARD_HEALTH_DEFAULT_WINDOW_MS,
  reviewDepth: 16,
  redInReview: 16,
  stallParked: 26,
  liveExecuting: 3,
  nonTerminalCards: 41,
};

function receipt(movement: number | null): BoardHealthSnapshot {
  return { ...REPORTED_RECEIPT, movement };
}

/** A board with live work and nothing wrong except the movement floor under test. */
function isolated(movement: number | null): BoardHealthSnapshot {
  return {
    windowMs: BOARD_HEALTH_DEFAULT_WINDOW_MS,
    movement,
    reviewDepth: 0,
    redInReview: 0,
    stallParked: 0,
    liveExecuting: 3,
    nonTerminalCards: 5,
  };
}

const VERDICTS: readonly BoardHealthVerdict[] = [
  "BOARD MOVING",
  "BOARD QUIET",
  "BOARD UNKNOWN",
  "ACTION DUE",
];

describe("evaluateBoardHealth — the reported three-run inversion", () => {
  /*
  The single mandated test. Clauses (a)-(f) of the card's Symptom Verification all assert here, over the
  reported receipt, on observable verdict strings, floor breaches, and the not-checked list.
  */
  it("reports the strongest bad verdict for a board that moved nothing, and never inverts as movement falls", () => {
    const due = evaluateBoardHealth(receipt(0));
    const single = evaluateBoardHealth(receipt(1));
    const double = evaluateBoardHealth(receipt(2));

    /* (a) zero movement on a non-empty board is the strongest bad verdict and NAMES the movement floor. */
    expect(due.verdict).toBe("ACTION DUE");
    expect(due.breachedFloors).toContain("movement");

    /* (b) severity is non-decreasing as movement decreases: rank(0) >= rank(1) >= rank(2). */
    expect(verdictRank(due.verdict)).toBeGreaterThanOrEqual(verdictRank(single.verdict));
    expect(verdictRank(single.verdict)).toBeGreaterThanOrEqual(verdictRank(double.verdict));

    /* The reported inversion itself: the good verdict is not what a zero-movement board answers. */
    expect(due.verdict).not.toBe("BOARD MOVING");
    expect(due.headline).toContain("ACTION DUE");
    expect(due.headline).toContain("moves/30m=0");

    /* (c) movement 1 with every other floor clean is the good verdict: the floor is not always-bad. */
    expect(evaluateBoardHealth(isolated(1)).verdict).toBe("BOARD MOVING");

    /* (d) red-in-review ALONE forces the due verdict while the board is moving. */
    const redAlone = evaluateBoardHealth({ ...isolated(4), redInReview: 1 });
    expect(redAlone.verdict).toBe("ACTION DUE");
    expect(redAlone.breachedFloors).toEqual(["redInReview"]);

    /* (d) stall-parked ALONE forces the due verdict while the board is moving. */
    const parkedAlone = evaluateBoardHealth({ ...isolated(4), stallParked: 1 });
    expect(parkedAlone.verdict).toBe("ACTION DUE");
    expect(parkedAlone.breachedFloors).toEqual(["stallParked"]);

    /* Both non-zero on the reported receipt, so neither can be quietly dropped from it. */
    expect(due.breachedFloors).toEqual(expect.arrayContaining(["redInReview", "stallParked"]));

    /* (e) an unmeasured floor suppresses the good verdict. */
    const unmeasured = evaluateBoardHealth({ ...isolated(4), liveExecuting: null });
    expect(unmeasured.verdict).toBe("BOARD UNKNOWN");
    expect(unmeasured.notChecked).toContain("liveExecuting");
    expect(unmeasured.verdict).not.toBe("BOARD MOVING");

    /* (f) the empty board is its own verdict and is never the moving-good one. */
    const empty = evaluateBoardHealth({
      windowMs: BOARD_HEALTH_DEFAULT_WINDOW_MS,
      movement: 0,
      reviewDepth: 0,
      redInReview: 0,
      stallParked: 0,
      liveExecuting: 0,
      nonTerminalCards: 0,
    });
    expect(empty.verdict).toBe("BOARD QUIET");
    expect(empty.verdict).not.toBe("BOARD MOVING");

    /* The receipt a person reads carries one line per floor. */
    expect(renderBoardHealthReceipt(due)).toHaveLength(due.floors.length + 1 + due.notes.length);
  });
});

describe("evaluateBoardHealth — narrow properties the single fixture cannot prove", () => {
  it("suppresses the good verdict for EVERY individually unmeasured floor, and names the cause", () => {
    const floors: BoardHealthFloorId[] = [
      "movement",
      "reviewDepth",
      "redInReview",
      "stallParked",
      "liveExecuting",
    ];
    for (const floor of floors) {
      const snapshot: BoardHealthSnapshot = { ...isolated(4), [floor]: null };
      const assessment = evaluateBoardHealth(snapshot);
      expect(assessment.verdict, floor).toBe("BOARD UNKNOWN");
      expect(assessment.notChecked, floor).toContain(floor);
      expect(assessment.verdict, floor).not.toBe("BOARD MOVING");
      const line = assessment.floors.find((entry) => entry.floor === floor);
      expect(line?.line, floor).toContain("NOT CHECKED");
      expect(line?.value).toBeNull();
    }
  });

  it("treats a board holding only terminal cards as an empty board, not as health", () => {
    /*
    The collector is what filters terminal cards out of `nonTerminalCards` (through the shared lane-role
    classification), so the authority's side of the contract is that an all-terminal board arrives here
    as a zero card count and answers QUIET — never MOVING, which is the word an operator acts on.
    */
    const assessment = evaluateBoardHealth({
      windowMs: BOARD_HEALTH_DEFAULT_WINDOW_MS,
      movement: 2,
      reviewDepth: 0,
      redInReview: 0,
      stallParked: 0,
      liveExecuting: 0,
      nonTerminalCards: 0,
    });
    expect(assessment.verdict).toBe("BOARD QUIET");
    expect(assessment.breachedFloors).toEqual([]);
  });

  it("refuses the good verdict for a board with live work whatever the movement threshold is set to", () => {
    /*
    The drift guard. The constant is exported so a threshold edit is one line, which means the guard
    cannot re-read the constant and call it proof; it asserts the bound the evaluator APPLIES and the
    verdict a zero-movement board gets, so an edit to 0 or to a negative number still cannot buy green.
    */
    expect(effectiveMovementFloor()).toBeGreaterThanOrEqual(1);
    expect(effectiveMovementFloor()).toBeGreaterThanOrEqual(Math.min(1, MOVEMENT_FLOOR));

    const idle = evaluateBoardHealth({ ...isolated(0), liveExecuting: 1 });
    expect(idle.verdict).toBe("ACTION DUE");
    expect(idle.breachedFloors).toContain("movement");

    /* The floor is satisfied one move above it, so the bound is not inverted into always-bad. */
    expect(evaluateBoardHealth({ ...isolated(effectiveMovementFloor()), liveExecuting: 1 }).verdict)
      .toBe("BOARD MOVING");
  });

  it("never counts a future-dated row as a move inside the window", () => {
    const nowMs = Date.parse("2026-12-01T12:00:00.000Z");
    const windowMs = BOARD_HEALTH_DEFAULT_WINDOW_MS;
    const inside = new Date(nowMs - 60_000).toISOString();
    const boundary = new Date(nowMs - windowMs).toISOString();
    const future = new Date(nowMs + 60_000).toISOString();
    const older = new Date(nowMs - windowMs - 60_000).toISOString();

    expect(countWindowMoves([{ timestamp: inside }], nowMs, windowMs)).toBe(1);
    /* The window is closed at its start: the boundary move counts. */
    expect(countWindowMoves([{ timestamp: boundary }], nowMs, windowMs)).toBe(1);
    expect(countWindowMoves([{ timestamp: future }], nowMs, windowMs)).toBe(0);
    expect(countWindowMoves([{ timestamp: older }], nowMs, windowMs)).toBe(0);
    /* An unparseable stamp is skipped rather than guessed at. */
    expect(countWindowMoves([{ timestamp: "not a date" }], nowMs, windowMs)).toBe(0);
    expect(countWindowMoves(
      [{ timestamp: future }, { timestamp: inside }, { timestamp: older }],
      nowMs,
      windowMs,
    )).toBe(1);
  });

  it("keeps a degraded lane vocabulary from reaching the good verdict even with every floor measured", () => {
    const assessment = evaluateBoardHealth({
      ...isolated(4),
      laneVocabularyDegraded: true,
      unownedLiveCards: 3,
    });
    expect(assessment.verdict).toBe("BOARD UNKNOWN");
    expect(assessment.notes.join("\n")).toContain("lane vocabulary degraded");
    expect(assessment.notes.join("\n")).toContain("3 live card(s)");
  });

  it("refuses the good verdict when the live-card count itself was never measured", () => {
    /*
    Not one of the five floors, and still a gate: every floor measured but the board read failed is the
    shape where "we could not see the board" would otherwise print as "the board is fine".
    */
    const assessment = evaluateBoardHealth({ ...isolated(4), nonTerminalCards: null });
    expect(assessment.verdict).toBe("BOARD UNKNOWN");
    expect(assessment.notes.join("\n")).toContain("non_terminal not measured");
  });

  it("orders every verdict so severity has one rank table the tests can cite", () => {
    const ranks = VERDICTS.map((verdict) => verdictRank(verdict));
    expect(new Set(ranks).size).toBe(VERDICTS.length);
    expect(verdictRank("ACTION DUE")).toBeGreaterThan(verdictRank("BOARD UNKNOWN"));
    expect(verdictRank("BOARD UNKNOWN")).toBeGreaterThan(verdictRank("BOARD QUIET"));
    expect(verdictRank("BOARD QUIET")).toBeGreaterThan(verdictRank("BOARD MOVING"));
  });

  it("reports a review queue over its floor as a breach of its own", () => {
    expect(evaluateBoardHealth({ ...isolated(4), reviewDepth: REVIEW_QUEUE_FLOOR - 1 }).verdict)
      .toBe("BOARD MOVING");
    const deep = evaluateBoardHealth({ ...isolated(4), reviewDepth: REVIEW_QUEUE_FLOOR });
    expect(deep.verdict).toBe("ACTION DUE");
    expect(deep.breachedFloors).toEqual(["reviewDepth"]);
  });

  it("leaves the executing-card count as a measured floor that cannot manufacture a breach", () => {
    /* A board with nobody in the execution lane and work flowing elsewhere is not a red alert. */
    const idleLane = evaluateBoardHealth({ ...isolated(4), liveExecuting: 0 });
    expect(idleLane.verdict).toBe("BOARD MOVING");
    expect(idleLane.breachedFloors).toEqual([]);
    /* But an unmeasured count still cannot read as healthy — covered floor by floor above. */
  });
});

/*
FNXC:BoardHealthSubjects 2026-12-15-00:58 (RUFU-1338):
A breached floor must be able to NAME the cards behind it. The measured incident was a receipt printing
`red_in_review=3 BREACH` and `stall_parked=353 BREACH` with no card id anywhere in the snapshot, so the
only surface that says ACTION DUE could not answer "which cards". These cases pin the subject-carrying
contract on the authority side; the collector side (which ids it supplies) is pinned in
`packages/engine/src/__tests__/board-health-reporter.test.ts`.
*/
describe("evaluateBoardHealth — breached floors name the cards behind them", () => {
  it("a breached floor carries its supplied ids and its printed line names them", () => {
    const assessment = evaluateBoardHealth({
      ...isolated(4),
      redInReview: 2,
      stallParked: 1,
      breachSubjects: { redInReview: ["RUFU-1", "RUFU-2"], stallParked: ["RUFU-9"] },
    });
    expect(assessment.verdict).toBe("ACTION DUE");
    const red = assessment.floors.find((entry) => entry.floor === "redInReview")!;
    const parked = assessment.floors.find((entry) => entry.floor === "stallParked")!;
    expect(red.subjectIds).toEqual(["RUFU-1", "RUFU-2"]);
    expect(red.subjectsOmitted).toBe(0);
    expect(red.line).toBe("red_in_review=2 BREACH [RUFU-1, RUFU-2]");
    expect(parked.subjectIds).toEqual(["RUFU-9"]);
    expect(parked.line).toBe("stall_parked=1 BREACH [RUFU-9]");
    /* The receipt still prints headline + one line per floor + notes — subjects live INSIDE the line. */
    expect(renderBoardHealthReceipt(assessment)).toHaveLength(
      assessment.floors.length + 1 + assessment.notes.length,
    );
  });

  it("caps the printed ids at BOARD_HEALTH_SUBJECT_CAP and states the remainder explicitly", () => {
    const supplied = Array.from({ length: 353 }, (_, index) => `RUFU-${index + 1}`);
    const assessment = evaluateBoardHealth({
      ...isolated(4),
      stallParked: 353,
      breachSubjects: { stallParked: supplied },
    });
    const parked = assessment.floors.find((entry) => entry.floor === "stallParked")!;
    expect(parked.subjectIds).toHaveLength(BOARD_HEALTH_SUBJECT_CAP);
    expect(parked.subjectsOmitted).toBe(353 - BOARD_HEALTH_SUBJECT_CAP);
    /* One line, still, with the cap plus an explicit "+N more". */
    expect(parked.line).toContain(`+${parked.subjectsOmitted} more]`);
    expect(parked.line.split("\n")).toHaveLength(1);
    expect(renderBoardHealthReceipt(assessment)).toHaveLength(
      assessment.floors.length + 1 + assessment.notes.length,
    );
  });

  it("prints no ids for a non-breached floor that still carries supplied ids", () => {
    const assessment = evaluateBoardHealth({
      ...isolated(4),
      breachSubjects: { redInReview: ["RUFU-7"] },
    });
    const red = assessment.floors.find((entry) => entry.floor === "redInReview")!;
    expect(red.breach).toBe(false);
    expect(red.subjectIds).toEqual([]);
    expect(red.subjectsOmitted).toBe(0);
    expect(red.line).toBe("red_in_review=0 ok");
  });

  it("prints no ids for an unmeasured floor and still says NOT CHECKED", () => {
    const assessment = evaluateBoardHealth({
      ...isolated(4),
      stallParked: null,
      breachSubjects: { stallParked: ["RUFU-9"] },
    });
    const parked = assessment.floors.find((entry) => entry.floor === "stallParked")!;
    expect(parked.value).toBeNull();
    expect(parked.subjectIds).toEqual([]);
    expect(parked.subjectsOmitted).toBe(0);
    expect(parked.line).toContain("NOT CHECKED");
    expect(parked.line).not.toContain("RUFU-9");
    expect(parked.line).not.toContain("[");
  });

  it("prints no ids for the movement breach, which carries no card subjects", () => {
    /* The movement floor counts column moves, not cards: the collector contract supplies no subject
       ids for it, and the breach line must print exactly the count and state it always printed. */
    const assessment = evaluateBoardHealth({
      ...isolated(0),
      breachSubjects: { stallParked: ["RUFU-9"] },
    });
    expect(assessment.verdict).toBe("ACTION DUE");
    expect(assessment.breachedFloors).toContain("movement");
    const movement = assessment.floors.find((entry) => entry.floor === "movement")!;
    expect(movement.subjectIds).toEqual([]);
    expect(movement.subjectsOmitted).toBe(0);
    expect(movement.line).toBe("moves/30m=0 BREACH");
  });

  it("a breached floor without supplied ids prints exactly as it does today", () => {
    const assessment = evaluateBoardHealth({ ...isolated(4), redInReview: 3 });
    const red = assessment.floors.find((entry) => entry.floor === "redInReview")!;
    expect(red.subjectIds).toEqual([]);
    expect(red.subjectsOmitted).toBe(0);
    expect(red.line).toBe("red_in_review=3 BREACH");
  });
});
