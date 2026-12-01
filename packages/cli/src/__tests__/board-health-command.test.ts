import { describe, expect, it, vi, afterEach } from "vitest";
import type { ActivityLogEntry, BoardHealthVerdict, Task } from "@fusion/core";
import type { BoardHealthStore } from "@fusion/engine";
import {
  BOARD_HEALTH_EXIT_CODES,
  boardHealthExitCode,
  runBoardHealth,
} from "../commands/board-health.js";

/*
FNXC:BoardHealthVerdict 2026-12-01-03:40 (RUFU-578):
What the CLI must guarantee is narrower than the collector and harder to keep: the exit code says exactly
one thing — `0` belongs to `BOARD MOVING` and to nothing else — and the text it prints is the shared
receipt rather than a sentence composed here. The reported incident was one word carrying two meanings, so
a second wording surface is the thing this file exists to forbid.

The store is injected through the collector's own narrow interface, and rows are stamped relative to the
real clock rather than mocked: a half-hour window measured against a clock the test also reads cannot
drift enough to change a verdict, and a fake timer here would only hide which clock the command uses.
*/

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-1",
    description: "test",
    title: "Test task",
    column: "in-progress",
    priority: "normal",
    dependencies: [],
    steps: [],
    currentStep: 0,
    paused: false,
    status: undefined,
    blockedBy: "",
    overlapBlockedBy: "",
    log: [],
    createdAt: minutesAgo(120),
    updatedAt: minutesAgo(120),
    ...overrides,
  } as Task;
}

function moveRow(id: string, timestamp: string): ActivityLogEntry {
  return { id, timestamp, type: "task:moved", taskId: "FN-1", details: "moved" };
}

/** A vocabulary the resolver can answer for, so the floors below are measured rather than degraded. */
const WORKFLOW_DEFINITIONS = [
  { id: "WF-1", name: "wf", description: "", kind: "workflow", ir: { version: "v2", id: "wf", nodes: [], edges: [], columns: [] } },
] as never;

function fakeStore(params: {
  tasks?: Task[];
  activityRows?: ActivityLogEntry[];
  vocabulary?: "resolved" | "absent";
}): BoardHealthStore {
  return {
    listTasks: async () => params.tasks ?? [],
    getActivityLog: async (options) => {
      let rows = (params.activityRows ?? [])
        .slice()
        .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
      if (options.type) rows = rows.filter((row) => row.type === options.type);
      if (options.since) {
        const since = Date.parse(options.since);
        rows = rows.filter((row) => Date.parse(row.timestamp) < since);
      }
      return rows.slice(0, options.limit ?? rows.length);
    },
    ...(params.vocabulary === "absent" ? {} : { listWorkflowDefinitions: async () => WORKFLOW_DEFINITIONS }),
  };
}

const LIVE_BOARD = [makeTask({ id: "FN-1", column: "in-progress" })];
const MOVES_INSIDE_WINDOW = [moveRow("m1", minutesAgo(4)), moveRow("m2", minutesAgo(12))];
const MOVES_OUTSIDE_WINDOW = MOVES_INSIDE_WINDOW.map((row) => ({ ...row, timestamp: minutesAgo(90) }));

afterEach(() => {
  vi.restoreAllMocks();
});

function captureOutput() {
  const lines: string[] = [];
  const errors: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  });
  return { lines, errors };
}

describe("fn board health — one verdict, one exit code, one shared receipt", () => {
  it("reserves exit code 0 for the good verdict and gives every other state its own code", () => {
    const verdicts: BoardHealthVerdict[] = ["BOARD MOVING", "BOARD QUIET", "BOARD UNKNOWN", "ACTION DUE"];
    const zeroExit = verdicts.filter((verdict) => boardHealthExitCode({ verdict } as never) === 0);

    expect(zeroExit).toEqual(["BOARD MOVING"]);
    expect(new Set(Object.values(BOARD_HEALTH_EXIT_CODES)).size).toBe(4);
    /* A board that completed nothing is not a breach, but it is no longer something a check stays green on. */
    expect(boardHealthExitCode({ verdict: "BOARD QUIET" } as never)).toBe(3);
    expect(boardHealthExitCode({ verdict: "ACTION DUE" } as never)).toBe(1);
    expect(boardHealthExitCode({ verdict: "BOARD UNKNOWN" } as never)).toBe(2);
  });

  it("exits nonzero and prints the breached floor when a board holding live work moved nothing", async () => {
    const out = captureOutput();
    const code = await runBoardHealth({
      store: fakeStore({ tasks: LIVE_BOARD, activityRows: MOVES_OUTSIDE_WINDOW }),
    });

    expect(code).toBe(1);
    const printed = out.lines.join("\n");
    expect(printed).toContain("ACTION DUE");
    expect(printed).toContain("moves/30m");
    expect(printed).toContain("review_depth");
    expect(printed).toContain("red_in_review");
    expect(printed).toContain("stall_parked");
    expect(printed).toContain("live_exec");
    /* The word that meant two things in the reported read must not come back as a verdict. */
    expect(printed).not.toMatch(/\bOK\b/);
  });

  it("exits zero and prints the moving verdict when the board actually moved", async () => {
    const out = captureOutput();
    const code = await runBoardHealth({ store: fakeStore({ tasks: LIVE_BOARD, activityRows: MOVES_INSIDE_WINDOW }) });

    expect(code).toBe(0);
    expect(out.lines.join("\n")).toContain("BOARD MOVING");
  });

  it("exits with the unreadable-board code when the lane vocabulary cannot be read", async () => {
    const out = captureOutput();
    const code = await runBoardHealth({
      store: fakeStore({ tasks: LIVE_BOARD, activityRows: MOVES_INSIDE_WINDOW, vocabulary: "absent" }),
    });

    expect(code).toBe(2);
    const printed = out.lines.join("\n");
    expect(printed).toContain("BOARD UNKNOWN");
    /* Every suppressed floor says so on its own line, so the operator sees WHAT was not measured. */
    expect(printed).toContain("NOT CHECKED (lane-vocabulary-degraded)");
    expect(printed).toContain("lane vocabulary degraded");
  });

  it("honours --window-minutes by moving the movement floor with it", async () => {
    captureOutput();
    const wide = await runBoardHealth({ store: fakeStore({ tasks: LIVE_BOARD, activityRows: MOVES_INSIDE_WINDOW }) });
    const narrow = await runBoardHealth({
      store: fakeStore({ tasks: LIVE_BOARD, activityRows: MOVES_INSIDE_WINDOW }),
      windowMinutes: 2,
    });

    expect(wide).toBe(0);
    /* The same two moves are outside a 2-minute window, so the board now reads as stalled. */
    expect(narrow).toBe(1);
  });

  it("emits machine-readable output under --json with the same verdict the receipt printed", async () => {
    const out = captureOutput();
    const code = await runBoardHealth({
      store: fakeStore({ tasks: LIVE_BOARD, activityRows: MOVES_OUTSIDE_WINDOW }),
      json: true,
    });

    const payload = JSON.parse(out.lines.join("\n"));
    expect(payload.verdict).toBe("ACTION DUE");
    expect(payload.exitCode).toBe(code);
    expect(payload.breachedFloors).toContain("movement");
    expect(Array.isArray(payload.floors)).toBe(true);
    expect(payload.floors.map((floor: { floor: string }) => floor.floor)).toEqual([
      "movement",
      "reviewDepth",
      "redInReview",
      "stallParked",
      "liveExecuting",
    ]);
  });

  it("reports a failed check as unreadable rather than as a pass", async () => {
    const out = captureOutput();
    const code = await runBoardHealth({
      store: {
        listTasks: async () => { throw new Error("store unreachable"); },
        getActivityLog: async () => { throw new Error("store unreachable"); },
        listWorkflowDefinitions: async () => { throw new Error("store unreachable"); },
      },
    });

    expect(code).toBe(2);
    expect(out.lines.join("\n")).toContain("BOARD UNKNOWN");
  });
});
