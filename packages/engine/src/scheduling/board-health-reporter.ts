/*
FNXC:BoardHealthVerdict 2026-12-01-03:20 (RUFU-578):
The live collector behind the board-health read. It GATHERS floors and never words a verdict —
`evaluateBoardHealth` in `@fusion/core` owns the vocabulary, so the printed receipt and the CLI exit code
can never disagree with each other the way a model-written summary could disagree with the number under
it.

Shape is the project-scoped reporter this one is modelled on (`backlog-pressure-reporter.ts`): resolve
lane roles from the PROJECT's vocabulary rather than a literal column id, then read the board ONCE with
`store.listTasks()` and classify in memory. There are no `getInProgressTasks` / `getReviewTasks` store
methods to call — those names survive only in a comment in `self-healing.ts`.

Every floor reports `null` when it was not measured. That is why the snapshot type is `number | null` and
not `number`: the reported incident was a read that printed `OK` for a board that had completed nothing,
and a floor that silently degrades to `0` is the same defect waiting to recur, because `0` looks like a
measurement and reads as healthy. A floor goes unmeasured here for exactly three reasons: its read
failed, the lane vocabulary degraded to legacy ids only, or the movement window's coverage could not be
proven.
*/

import {
  BOARD_HEALTH_DEFAULT_WINDOW_MS,
  REVIEW_ROLES,
  TERMINAL_ROLES,
  countWindowMoves,
  getTaskMergeBlocker,
  resolveProjectColumnsForRoles,
  type ActivityEventType,
  type ActivityLogEntry,
  type BoardHealthFloorId,
  type BoardHealthSnapshot,
  type BoardHealthUnknownCode,
  type ListTasksOptions,
  type Task,
  type WorkflowDefinition,
} from "@fusion/core";

/**
 * Page size for the move-entry walk. A FULL page proves nothing on its own, so the walk keeps advancing
 * until it has proven the window is covered (see `collectMovementFloor`).
 */
export const MOVEMENT_PAGE_LIMIT = 500;

/** Pages one read may advance before giving up and reporting the floor unmeasured. */
export const MOVEMENT_PAGE_BUDGET = 4;

/**
 * The store surface this collector needs. Deliberately narrow — the pattern
 * `ProjectLaneVocabularyStore` sets — so a caller holding a partial store, and every test fake, can pass
 * one without implementing a whole `TaskStore`.
 */
export interface BoardHealthStore {
  listTasks(options?: ListTasksOptions): Promise<Task[]>;
  getActivityLog?: (options: {
    limit?: number;
    since?: string;
    type?: ActivityEventType;
    taskId?: string;
  }) => Promise<ActivityLogEntry[]>;
  listWorkflowDefinitions?: () => Promise<ReadonlyArray<WorkflowDefinition>>;
}

export interface BoardHealthReporterOptions {
  store: BoardHealthStore;
  /** Window for the movement floor. Defaults to the half-hour the reported receipt used. */
  windowMs?: number;
  /** Injectable clock: a future-dated activity row is not a move, so the read needs a real `now`. */
  now?: () => number;
}

/** Lane roles a LIVE card may legitimately stand in, for the ownership consequence probe. */
const LIVE_LANE_ROLES: ReadonlyArray<"intake" | "hold" | "countsTowardWip"> = [
  "intake",
  "hold",
  "countsTowardWip",
];

/** The lanes the empty read of `undefined` would otherwise let through as a plausible 0. */
const LANE_FLOORS: readonly BoardHealthFloorId[] = [
  "reviewDepth",
  "redInReview",
  "stallParked",
  "liveExecuting",
];

function parseTimestamp(value: string | undefined): number | null {
  if (typeof value !== "string") return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

/*
FNXC:BoardHealthVerdict 2026-12-01-03:20 (RUFU-578):
THE CURSOR TRAP, which is the seam the reported read had to get wrong to produce the numbers it did. The
activity-log read returns newest-first rows and its `since` option is a STRICTLY OLDER-THAN cursor
(`conditions.push(lt(schema.project.activityLog.timestamp, options.since))` in
`packages/core/src/task-store/async/async-audit.ts`), not a window start. Passing the window start to it
returns rows OLDER than the window and excludes every row inside it — a window count of `0` on the busiest
board in the fleet, which is precisely how "nothing moved" and "the read could not see the moves" end up
printing the same number.

So the walk never seeds `since` from the window. It fetches the newest page with NO cursor, filters in
memory through the shared `countWindowMoves` rule (which is also what excludes future-dated rows), and
may only advance `since` from a timestamp it has already fetched.

COVERAGE, not page-fullness, is what a count is worth. A full page whose oldest row still sits inside the
window proves nothing about the rest of the window, so the walk advances; coverage is proven either by an
oldest row older than the window start or by the log running out. Running out the page budget reports the
floor UNMEASURED — never the partial number, which is the low-count lie this card exists to remove.

One deliberate refinement over the card's wording ("page length equals the requested limit ⇒ unmeasured"):
taken literally that answers UNKNOWN for every board busier than one page, replacing an inverted verdict
with an unreadable one. The condition actually enforced is full-page AND window-not-yet-covered, and the
result is still unmeasured and still never a low number.
*/
interface MovementMeasurement {
  value: number | null;
  unknown?: BoardHealthUnknownCode;
}

async function collectMovementFloor(
  store: BoardHealthStore,
  windowMs: number,
  nowMs: number,
): Promise<MovementMeasurement> {
  if (typeof store.getActivityLog !== "function") {
    return { value: null, unknown: "authority-unavailable" };
  }

  const windowStart = nowMs - windowMs;
  let cursor: string | undefined;
  let count = 0;
  let covered = false;

  for (let page = 0; page < MOVEMENT_PAGE_BUDGET; page += 1) {
    let rows: ActivityLogEntry[];
    try {
      /* `since` is seeded ONLY from a timestamp already fetched — never from the window start. */
      rows = await store.getActivityLog({
        limit: MOVEMENT_PAGE_LIMIT,
        type: "task:moved",
        ...(cursor ? { since: cursor } : {}),
      });
    } catch {
      return { value: null, unknown: "read-failed" };
    }

    if (rows.length === 0) {
      /* The log holds nothing older: everything inside the window has been seen. */
      covered = true;
      break;
    }

    count += countWindowMoves(rows, nowMs, windowMs);

    let oldest: number | null = null;
    for (const row of rows) {
      const at = parseTimestamp(row.timestamp);
      if (at !== null && (oldest === null || at < oldest)) oldest = at;
    }
    if (oldest === null) {
      /* Every row on the page carried an unparseable stamp, so nothing on it can be trusted. */
      return { value: null, unknown: "read-failed" };
    }

    if (oldest < windowStart) {
      covered = true;
      break;
    }
    if (rows.length < MOVEMENT_PAGE_LIMIT) {
      /* A short page ends the log, so the window is fully observed even if nothing predates it. */
      covered = true;
      break;
    }

    const lastAt = parseTimestamp(rows[rows.length - 1]?.timestamp);
    const cursorAt = cursor === undefined ? null : parseTimestamp(cursor);
    if (lastAt === null || (cursorAt !== null && lastAt >= cursorAt)) {
      /* The cursor stopped advancing; another page would re-read the same rows forever. */
      return { value: null, unknown: "read-truncated" };
    }
    cursor = new Date(lastAt).toISOString();
  }

  if (!covered) return { value: null, unknown: "read-truncated" };
  return { value: count };
}

/*
FNXC:BoardHealthVerdict 2026-12-01-03:20 (RUFU-578):
`resolveProjectColumnsForRoles` NEVER throws: an absent or throwing definition list returns the legacy
column ids alone and a single unparseable definition is skipped in silence. "A read that throws means
unmeasured" is therefore structurally blind to the degradation this board actually has, so the collector
probes for it itself — and hands the definitions it already read to the resolver, so one board pass pays
for one definition read instead of four.

THE WIDENING OPTION IS DELIBERATELY NOT SET. `untraitedProject: "declared-columns"` exists for surfaces
that resolve ONE card's lane, and the module's own contract records that an aggregator must not widen its
role keying with it (#2864, #2866). Enabling it here would pull cards that no role owns into the review
and execution counts — inflating numbers an operator reads — and would erase the consequence probe below,
whose whole point is that a live card sits where no role query can see it.
*/
interface LaneColumns {
  review: ReadonlySet<string>;
  execution: ReadonlySet<string>;
  terminal: ReadonlySet<string>;
  liveLanes: ReadonlySet<string>;
}

interface VocabularyProbe {
  degraded: boolean;
  columns: LaneColumns;
}

async function probeLaneVocabulary(store: BoardHealthStore): Promise<VocabularyProbe> {
  /*
  Degradation is decided HERE because `resolveProjectColumnsForRoles` swallows both cases, and the
  replay store below reproduces the same read — absent method or throwing method — so the resolver still
  hands back its documented legacy ids. Degrading the probe to EMPTY sets instead would report every
  legacy-lane card as unowned, which over-states the damage on the one number degraded mode prints.
  */
  let definitions: ReadonlyArray<WorkflowDefinition> | null = null;
  let degraded = false;
  if (typeof store.listWorkflowDefinitions !== "function") {
    degraded = true;
  } else {
    try {
      definitions = await store.listWorkflowDefinitions();
    } catch {
      degraded = true;
    }
  }

  const replayStore = {
    listWorkflowDefinitions:
      degraded === false
        ? async () => definitions as ReadonlyArray<WorkflowDefinition>
        : async (): Promise<ReadonlyArray<WorkflowDefinition>> => {
            if (definitions === null) throw new Error("lane vocabulary unreadable");
            return definitions;
          },
  };
  const [review, execution, terminal, liveLanes] = await Promise.all([
    resolveProjectColumnsForRoles(replayStore, REVIEW_ROLES),
    resolveProjectColumnsForRoles(replayStore, ["countsTowardWip"]),
    resolveProjectColumnsForRoles(replayStore, TERMINAL_ROLES),
    resolveProjectColumnsForRoles(replayStore, LIVE_LANE_ROLES),
  ]);

  return { degraded, columns: { review, execution, terminal, liveLanes } };
}

/** One board read per pass. A throwing read makes every lane-derived floor unmeasured, never empty. */
async function safeBoardRead(store: BoardHealthStore): Promise<Task[] | null> {
  try {
    return await store.listTasks({ slim: true, excludeLog: true, includeArchived: false });
  } catch {
    return null;
  }
}

/**
 * Gather one board-health snapshot from the real authorities.
 *
 * Nothing here words a verdict, and nothing here turns a failed read into a zero.
 */
export async function collectBoardHealthSnapshot(
  options: BoardHealthReporterOptions,
): Promise<BoardHealthSnapshot> {
  const windowMs =
    typeof options.windowMs === "number" && Number.isFinite(options.windowMs) && options.windowMs > 0
      ? options.windowMs
      : BOARD_HEALTH_DEFAULT_WINDOW_MS;
  const nowMs = options.now ? options.now() : Date.now();

  const unknowns: Partial<Record<BoardHealthFloorId, BoardHealthUnknownCode>> = {};
  const markLaneFloorsUnknown = (reason: BoardHealthUnknownCode): void => {
    for (const floor of LANE_FLOORS) unknowns[floor] = reason;
  };

  const [movement, vocabulary] = await Promise.all([
    collectMovementFloor(options.store, windowMs, nowMs),
    probeLaneVocabulary(options.store),
  ]);
  if (movement.unknown) unknowns.movement = movement.unknown;

  const snapshot: BoardHealthSnapshot = {
    windowMs,
    movement: movement.value,
    reviewDepth: null,
    redInReview: null,
    stallParked: null,
    liveExecuting: null,
    /* `null` until a board read proves it: an unmeasured card count must not read as an empty board. */
    nonTerminalCards: null,
    unknowns,
    laneVocabularyDegraded: vocabulary.degraded,
    unownedLiveCards: null,
  };

  const board = await safeBoardRead(options.store);
  if (board === null) {
    markLaneFloorsUnknown("read-failed");
    return snapshot;
  }

  const columns = vocabulary.columns;
  /*
  The terminal set is the ONLY emptiness authority used here — `done` for a legacy board, whatever a
  project's `complete`-trait column is called. No hand-coded terminal lane list lives in this file, and
  the same resolved set is what `isTerminalColumnRole` answers for at per-card seams.
  */
  const live = board.filter((task) => !columns.terminal.has(task.column));
  /*
  FNXC:BoardHealthVerdict 2026-12-01-03:20 (RUFU-578):
  The consequence probe runs in BOTH modes, because the damage it names is the same in each: a live card
  standing in a column NO resolved role set claims. In a healthy read that means a project renamed a lane
  without declaring its trait; in a degraded read the sets are legacy ids only, so a renamed lane is
  precisely what is missing. It is the one degraded-mode number worth printing — it says what the
  degraded read cannot see — and because it proves the counts would be computed against a vocabulary that
  missed real cards, it also marks the read degraded, which is what keeps the good verdict out of reach.
  */
  const owned = new Set<string>([
    ...columns.review,
    ...columns.execution,
    ...columns.terminal,
    ...columns.liveLanes,
  ]);
  snapshot.unownedLiveCards = live.filter((task) => !owned.has(task.column)).length;
  if (snapshot.unownedLiveCards > 0) snapshot.laneVocabularyDegraded = true;

  if (vocabulary.degraded) {
    /*
    The lane floors are unmeasured, not zero: they would be computed over legacy ids only, which on a
    renamed board is a subset nobody owns — a plausible number that is simply wrong.
    */
    markLaneFloorsUnknown("lane-vocabulary-degraded");
    return snapshot;
  }

  const inLane = (lane: ReadonlySet<string>): Task[] => live.filter((task) => lane.has(task.column));
  const reviewCards = inLane(columns.review);
  const executionCards = inLane(columns.execution);

  /*
  Red-in-review reuses `getTaskMergeBlocker`, the SAME predicate the merge authority honours, so the board
  verdict can never disagree with why a card will not merge. `requiredPreMergeStepIds` is deliberately
  omitted: the door's documented results-only view is the wider scan, which can over-report a refusal but
  cannot hide one — the safe direction for a read whose failure mode is silence.
  */
  let red = 0;
  let redComplete = true;
  /*
  FNXC:BoardHealthSubjects 2026-12-15-00:58 (RUFU-1338):
  The red ids are collected INSIDE the existing `getTaskMergeBlocker` loop — the ids this floor names
  are the very cards the merge authority refused, never every review card, and the loop's `break` on a
  throwing card means the floor goes unmeasured and therefore carries no names (a partial id list of a
  failed measurement is the plausible-number lie this module removes). Sorted ascending with
  `localeCompare` so the same card set prints the same five names regardless of store order.
  */
  const redSubjectIds: string[] = [];
  for (const task of reviewCards) {
    try {
      if (getTaskMergeBlocker(task, { reviewColumns: columns.review })) {
        red += 1;
        redSubjectIds.push(task.id);
      }
    } catch {
      redComplete = false;
      break;
    }
  }

  /* `Task["stallReason"]` is derived at every store hydration site; non-null means the card is parked. */
  const parkedCards = live.filter((task) => task.stallReason != null);
  const parked = parkedCards.length;

  snapshot.nonTerminalCards = live.length;
  snapshot.reviewDepth = redComplete ? reviewCards.length : null;
  snapshot.redInReview = redComplete ? red : null;
  snapshot.stallParked = parked;
  snapshot.liveExecuting = executionCards.length;
  if (!redComplete) unknowns.redInReview = "read-failed";

  /*
  FNXC:BoardHealthSubjects 2026-12-15-00:58 (RUFU-1338):
  Subject ids ride ONLY floors whose value is a measurement. `redInReview` supplies ids only when the
  red loop completed (`redComplete`); when it broke, the floor is `null`/read-failed and supplies none.
  Both early returns above (`board === null`, `vocabulary.degraded`) already leave `breachSubjects`
  absent, so an unmeasured floor never carries names. No extra store read: every id comes from rows
  this pass already holds.
  */
  const breachSubjects: Partial<Record<BoardHealthFloorId, readonly string[]>> = {};
  if (redComplete) {
    breachSubjects.redInReview = [...redSubjectIds].sort((a, b) => a.localeCompare(b));
  }
  breachSubjects.stallParked = parkedCards
    .map((task) => task.id)
    .sort((a, b) => a.localeCompare(b));
  snapshot.breachSubjects = breachSubjects;

  return snapshot;
}
