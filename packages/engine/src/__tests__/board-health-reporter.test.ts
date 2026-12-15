import { describe, expect, it, vi, afterEach } from "vitest";
import {
  evaluateBoardHealth,
  verdictRank,
  type ActivityLogEntry,
  type Task,
  type WorkflowDefinition,
} from "@fusion/core";
import {
  MOVEMENT_PAGE_BUDGET,
  MOVEMENT_PAGE_LIMIT,
  collectBoardHealthSnapshot,
  type BoardHealthStore,
} from "../scheduling/board-health-reporter.js";

/*
FNXC:BoardHealthVerdict 2026-12-01-03:40 (RUFU-578):
The collector is where the reported inversion could silently come back, because the pure evaluator can no
longer produce it: the collector can hand the evaluator a `0` that is not a measurement. So this file is
built around one principle — a fake that reproduces the STORE'S OWN READ SEMANTICS rather than the shape
the collector wants. `getActivityLog`'s `since` is a strictly-older-than cursor, and a fake that treated it
as a window start would make the cursor bug pass.
*/

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const WINDOW_MS = 30 * 60_000;

function minutesAgo(minutes: number): string {
  return new Date(NOW - minutes * 60_000).toISOString();
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-1",
    description: "test",
    title: "Test task",
    column: "todo",
    priority: "normal",
    dependencies: [],
    steps: [],
    currentStep: 0,
    paused: false,
    status: undefined,
    blockedBy: "",
    overlapBlockedBy: "",
    log: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  } as Task;
}

function moveRow(id: string, timestamp: string): ActivityLogEntry {
  return { id, timestamp, type: "task:moved", taskId: "FN-1", details: "moved" };
}

/*
FNXC:BoardHealthVerdict 2026-12-01-03:40 (RUFU-578):
THE FIXTURE THAT GUARDS THE TRAP. `since` filters with the store's own strict `<` (`lt(timestamp, since)`
in `packages/core/src/task-store/async/async-audit.ts`), rows come back newest-first, and `limit` is a
page size. A collector that seeded `since` from the WINDOW START would get back only the rows OLDER than
the window here, count zero of them, see an oldest row older than the window start, conclude the window
was covered, and report `movement: 0` for a board that moved three times.
*/
function activityLogRead(rows: ActivityLogEntry[]) {
  return vi.fn(async (options: { limit?: number; since?: string; type?: string }) => {
    let out = rows
      .slice()
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
    if (options.type) out = out.filter((row) => row.type === options.type);
    if (options.since) {
      const since = Date.parse(options.since);
      out = out.filter((row) => Date.parse(row.timestamp) < since);
    }
    return out.slice(0, options.limit ?? out.length);
  });
}

/** A board vocabulary that renamed every lane, so no test below can pass on a hard-coded id. */
const RENAMED_VOCABULARY = {
  version: "v2",
  id: "custom:health",
  nodes: [],
  edges: [],
  columns: [
    { id: "qodo", name: "Qodo", traits: [{ trait: "intake" }] },
    { id: "hold-for-slot", name: "Hold", traits: [{ trait: "hold", config: { release: "capacity" } }] },
    { id: "building", name: "Building", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
    { id: "signoff", name: "Signoff", traits: [{ trait: "merge" }] },
    { id: "shipped", name: "Shipped", traits: [{ trait: "complete" }] },
  ],
};

function store(params: {
  tasks?: Task[];
  activityRows?: ActivityLogEntry[];
  activity?: BoardHealthStore["getActivityLog"];
  listTasksThrows?: boolean;
  vocabulary?: "legacy" | "renamed" | "throw" | "absent";
}): BoardHealthStore {
  const listTasks = vi.fn(async () => {
    if (params.listTasksThrows) throw new Error("board read exploded");
    return params.tasks ?? [];
  });

  const definitions = (() => {
    if (params.vocabulary === "absent") return undefined;
    if (params.vocabulary === "throw") return vi.fn(async (): Promise<ReadonlyArray<WorkflowDefinition>> => {
      throw new Error("definition read exploded");
    });
    const ir = params.vocabulary === "renamed" ? RENAMED_VOCABULARY : { version: "v2", id: "b", nodes: [], edges: [], columns: [] };
    return vi.fn(async () => [{ id: "WF-1", name: "wf", description: "", kind: "workflow", ir }] as unknown as ReadonlyArray<WorkflowDefinition>);
  })();

  return {
    listTasks,
    getActivityLog: params.activity ?? activityLogRead(params.activityRows ?? []),
    ...(definitions ? { listWorkflowDefinitions: definitions } : {}),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("collectBoardHealthSnapshot — measured floors, never a low number standing in for one", () => {
  it("counts the moves inside the window with a cursor that is never the window start", async () => {
    const store_ = store({
      vocabulary: "renamed",
      activityRows: [
        moveRow("m1", minutesAgo(4)),
        moveRow("m2", minutesAgo(9)),
        moveRow("m3", minutesAgo(22)),
        /* Older than the window: present so that a mis-seeded cursor would find ONLY these. */
        moveRow("old1", minutesAgo(60)),
        moveRow("old2", minutesAgo(140)),
        /* A different event type inside the window must not join the movement count. */
        { ...moveRow("other", minutesAgo(2)), type: "task:updated" as ActivityLogEntry["type"] },
      ],
      tasks: [makeTask({ id: "FN-1", column: "building" })],
    });

    const snapshot = await collectBoardHealthSnapshot({ store: store_, windowMs: WINDOW_MS, now: () => NOW });

    expect(snapshot.movement).toBe(3);
    expect(snapshot.unknowns.movement).toBeUndefined();
    /* The first page is fetched with NO cursor at all — the window is filtered in memory. */
    const firstCall = store_.getActivityLog?.mock.calls[0]?.[0] as { since?: string } | undefined;
    expect(firstCall?.since).toBeUndefined();
    const windowStartIso = new Date(NOW - WINDOW_MS).toISOString();
    for (const call of store_.getActivityLog?.mock.calls ?? []) {
      expect((call[0] as { since?: string })?.since).not.toBe(windowStartIso);
    }
  });

  it("reports an unmeasured movement floor when the pages never cover the window", async () => {
    /* Every page comes back FULL with rows still inside the window: coverage is never proven. */
    const fullPage = Array.from({ length: MOVEMENT_PAGE_LIMIT }, (_, i) =>
      moveRow(`m${i}`, minutesAgo(1)),
    );
    const activity = vi.fn(async () => fullPage);
    const snapshot = await collectBoardHealthSnapshot({
      store: store({ activity, tasks: [makeTask({ column: "building" })], vocabulary: "renamed" }),
      windowMs: WINDOW_MS,
      now: () => NOW,
    });

    expect(snapshot.movement).toBeNull();
    expect(snapshot.unknowns.movement).toBe("read-truncated");
    /* Bounded: the walk never re-reads a page whose cursor has stopped advancing. */
    expect(activity.mock.calls.length).toBeLessThanOrEqual(MOVEMENT_PAGE_BUDGET);
    expect(activity.mock.calls.length).toBeGreaterThan(1);
  });

  it("reports the movement floor unmeasured when its read throws or the authority is absent", async () => {
    const throwing = await collectBoardHealthSnapshot({
      store: store({ activity: vi.fn(async () => { throw new Error("log read exploded"); }) }),
      now: () => NOW,
    });
    expect(throwing.movement).toBeNull();
    expect(throwing.unknowns.movement).toBe("read-failed");

    const absent = await collectBoardHealthSnapshot({
      store: { listTasks: async () => [] },
      now: () => NOW,
    });
    expect(absent.movement).toBeNull();
    expect(absent.unknowns.movement).toBe("authority-unavailable");
  });

  it("marks the lane floors unmeasured and names the consequence when the vocabulary degrades", async () => {
    const snapshot = await collectBoardHealthSnapshot({
      store: store({
        vocabulary: "throw",
        tasks: [
          makeTask({ id: "FN-1", column: "todo" }),
          /* A live card in a lane no legacy id names: the damage the degraded read cannot count. */
          makeTask({ id: "FN-2", column: "signoff" }),
        ],
      }),
      now: () => NOW,
    });

    expect(snapshot.laneVocabularyDegraded).toBe(true);
    expect(snapshot.reviewDepth).toBeNull();
    expect(snapshot.redInReview).toBeNull();
    expect(snapshot.stallParked).toBeNull();
    expect(snapshot.liveExecuting).toBeNull();
    expect(snapshot.unknowns.reviewDepth).toBe("lane-vocabulary-degraded");
    /* The consequence line is a real number even when the counts above it are not. */
    expect(snapshot.unownedLiveCards).toBe(1);

    /* And the verdict the evaluator reaches from it is never the good one. */
    expect(evaluateBoardHealth(snapshot).verdict).toBe("BOARD UNKNOWN");
  });

  it("classifies lanes by resolved role, not by a literal column id", async () => {
    const snapshot = await collectBoardHealthSnapshot({
      store: store({
        vocabulary: "renamed",
        tasks: [
          makeTask({ id: "FN-1", column: "building" }),
          makeTask({ id: "FN-2", column: "building" }),
          makeTask({ id: "FN-3", column: "signoff", status: "failed", error: "gate red" }),
          makeTask({ id: "FN-4", column: "signoff" }),
          makeTask({ id: "FN-5", column: "shipped" }),
          makeTask({ id: "FN-6", column: "hold-for-slot", stallReason: { code: "merge-blocker", reason: "task is marked 'failed'", observedAt: minutesAgo(6) } }),
        ],
      }),
      now: () => NOW,
    });

    expect(snapshot.liveExecuting).toBe(2);
    expect(snapshot.reviewDepth).toBe(2);
    /* Red-in-review is `getTaskMergeBlocker`'s own answer, not a status guess. */
    expect(snapshot.redInReview).toBe(1);
    expect(snapshot.stallParked).toBe(1);
    /* `shipped` is the project's complete-role column, so it is terminal without being named `done`. */
    expect(snapshot.nonTerminalCards).toBe(5);
    expect(snapshot.unownedLiveCards).toBe(0);
    expect(evaluateBoardHealth(snapshot).verdict).toBe("ACTION DUE");
  });

  it("counts a board holding only terminal cards as empty rather than healthy", async () => {
    const snapshot = await collectBoardHealthSnapshot({
      store: store({
        vocabulary: "renamed",
        tasks: [makeTask({ id: "FN-1", column: "shipped" }), makeTask({ id: "FN-2", column: "done" })],
        activityRows: [moveRow("m1", minutesAgo(3))],
      }),
      now: () => NOW,
    });

    expect(snapshot.nonTerminalCards).toBe(0);
    expect(evaluateBoardHealth(snapshot).verdict).toBe("BOARD QUIET");
  });

  it("marks every lane floor unmeasured when the board read itself fails", async () => {
    const snapshot = await collectBoardHealthSnapshot({
      store: store({ listTasksThrows: true, activityRows: [moveRow("m1", minutesAgo(3))] }),
      now: () => NOW,
    });

    expect(snapshot.movement).toBe(1);
    expect(snapshot.nonTerminalCards).toBeNull();
    expect(snapshot.unknowns.reviewDepth).toBe("read-failed");
    expect(evaluateBoardHealth(snapshot).verdict).toBe("BOARD UNKNOWN");
  });

  it("reads the clock from the injected time, not from a frozen constant", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));

    const snapshot = await collectBoardHealthSnapshot({
      store: store({
        vocabulary: "renamed",
        activityRows: [moveRow("m1", minutesAgo(5))],
        tasks: [makeTask({ column: "building" })],
      }),
    });

    expect(snapshot.movement).toBe(1);
    /* No `windowMs` passed: the default is the half-hour the reported receipt used. */
    expect(snapshot.windowMs).toBe(30 * 60_000);
  });

  /*
  FNXC:BoardHealthSubjects 2026-12-15-00:58 (RUFU-1338):
  The collector is where the breach gets its NAME. The measured receipt printed
  `red_in_review=3 BREACH` and `stall_parked=353 BREACH` with no card anywhere, and the ids were in the
  collector's hands the whole time. These cases pin that the ids supplied are the very cards the merge
  authority refused and the very cards carrying a stallReason - never every review card - and that an
  unmeasured floor supplies none.
  */
  it("supplies breachSubjects from the refused and parked cards it already measured", async () => {
    const tasks = [
      makeTask({ id: "FN-1", column: "building" }),
      /* A clean review card: must NOT appear in redInReview subjects. */
      makeTask({ id: "FN-4", column: "signoff" }),
      makeTask({ id: "FN-3", column: "signoff", status: "failed", error: "gate red" }),
      makeTask({ id: "FN-5", column: "shipped" }),
      makeTask({ id: "FN-6", column: "hold-for-slot", stallReason: { code: "merge-blocker", reason: "task is marked 'failed'", observedAt: minutesAgo(6) } }),
    ];

    const snapshot = await collectBoardHealthSnapshot({
      store: store({ vocabulary: "renamed", tasks }),
      now: () => NOW,
    });

    /* The red subject is the card `getTaskMergeBlocker` refused, not every review card. */
    expect(snapshot.redInReview).toBe(1);
    expect(snapshot.breachSubjects?.redInReview).toEqual(["FN-3"]);
    expect(snapshot.breachSubjects?.stallParked).toEqual(["FN-6"]);
  });

  it("sorts the supplied subject ids ascending regardless of store order", async () => {
    const tasks = [
      makeTask({ id: "RUFU-9", column: "signoff", status: "failed", error: "gate red" }),
      makeTask({ id: "RUFU-2", column: "signoff", status: "failed", error: "gate red" }),
      makeTask({ id: "RUFU-5", column: "hold-for-slot", stallReason: { code: "merge-blocker", reason: "parked", observedAt: minutesAgo(6) } }),
      makeTask({ id: "RUFU-1", column: "hold-for-slot", stallReason: { code: "pre-merge-gate-pending", reason: "parked", observedAt: minutesAgo(6) } }),
    ];

    const forward = await collectBoardHealthSnapshot({
      store: store({ vocabulary: "renamed", tasks }),
      now: () => NOW,
    });
    const reversed = await collectBoardHealthSnapshot({
      store: store({ vocabulary: "renamed", tasks: tasks.slice().reverse() }),
      now: () => NOW,
    });

    expect(forward.breachSubjects?.redInReview).toEqual(["RUFU-2", "RUFU-9"]);
    expect(reversed.breachSubjects?.redInReview).toEqual(["RUFU-2", "RUFU-9"]);
    expect(forward.breachSubjects?.stallParked).toEqual(["RUFU-1", "RUFU-5"]);
    expect(reversed.breachSubjects?.stallParked).toEqual(["RUFU-1", "RUFU-5"]);
  });

  it("supplies no lane subject ids when the board read fails or the vocabulary is absent", async () => {
    const readFailed = await collectBoardHealthSnapshot({
      store: store({
        listTasksThrows: true,
        activityRows: [moveRow("m1", minutesAgo(3))],
      }),
      now: () => NOW,
    });
    expect(readFailed.breachSubjects).toBeUndefined();

    const absentVocabulary = await collectBoardHealthSnapshot({
      store: store({
        vocabulary: "absent",
        tasks: [
          makeTask({ id: "FN-3", column: "signoff", status: "failed", error: "gate red" }),
          makeTask({ id: "FN-6", column: "hold-for-slot", stallReason: { code: "merge-blocker", reason: "parked", observedAt: minutesAgo(6) } }),
        ],
        activityRows: [moveRow("m1", minutesAgo(3))],
      }),
      now: () => NOW,
    });
    expect(absentVocabulary.reviewDepth).toBeNull();
    expect(absentVocabulary.breachSubjects).toBeUndefined();
  });

  /*
  FNXC:BoardHealthVerdict 2026-12-01-03:40 (RUFU-578):
  The reported three-run incident, end to end through the collector rather than the pure evaluator, and
  with the board deliberately free of any other breach so the ONLY thing that can change severity is the
  movement floor. A board that read `moves/30m=3 -> ACTION DUE` and `moves/30m=0 -> OK` is the defect;
  severity falling as movement falls must be impossible here too, not just in the unit seam.
  */
  it("reproduces the reported incident end to end: three moves print healthy, none do not", async () => {
    const board = [makeTask({ id: "FN-1", column: "building" }), makeTask({ id: "FN-2", column: "qodo" })];
    const insideWindow = [moveRow("m1", minutesAgo(3)), moveRow("m2", minutesAgo(11)), moveRow("m3", minutesAgo(19))];
    const outsideWindow = insideWindow.map((row) => ({ ...row, timestamp: minutesAgo(90) }));

    const moving = await collectBoardHealthSnapshot({
      store: store({ vocabulary: "renamed", tasks: board, activityRows: insideWindow }),
      now: () => NOW,
    });
    const stalled = await collectBoardHealthSnapshot({
      store: store({ vocabulary: "renamed", tasks: board, activityRows: outsideWindow }),
      now: () => NOW,
    });

    expect(moving.movement).toBe(3);
    expect(evaluateBoardHealth(moving).verdict).toBe("BOARD MOVING");

    expect(stalled.movement).toBe(0);
    expect(evaluateBoardHealth(stalled).verdict).toBe("ACTION DUE");
    expect(evaluateBoardHealth(stalled).breachedFloors).toEqual(["movement"]);
    /* Severity moved the WRONG WAY in the reported read: more movement, worse verdict. */
    expect(verdictRank(evaluateBoardHealth(stalled).verdict)).toBeGreaterThan(
      verdictRank(evaluateBoardHealth(moving).verdict),
    );
  });
});
