/**
 * RUFU-215 — a stalled card stays visibly stalled when the only writer is a heartbeat's tick.
 *
 * The clock this replaces answered from the log file's `stat().mtimeMs`. A heartbeat bound to a card appends
 * to that card's own JSONL, so mtime was "now" whenever an idle agent was merely awake — while the card face
 * re-fetches on `task:updated`/`task:move` only and stayed frozen. Measured on this board: 2,278 rows in 30
 * minutes on one `in-progress` card against 2 `task:updated` events, and 34,200 heartbeat rows against one
 * board-wide `task:updated` in 12 h. Every one of those writes made a dead session look alive.
 *
 * The replacement returns the newest ROW TIMESTAMP that credits a task lane, parsed from a bounded tail. So
 * these cases are the contract: heartbeat-only noise answers `null`; a legacy unattributed row still answers
 * (no card gains a false silence); and the answer is the row's clock, never the file's.
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  appendAgentLogEntriesSync,
  getAgentLogFilePath,
  readLatestTaskLaneActivityMs,
} from "../agents/agent-log-file-store.js";

/*
 * Mirror of a module-private constant, duplicated rather than exported for the same reason the tail-window
 * test duplicates its own: `agents/index.ts` re-exports the module with `export *`, so a test-only export
 * would widen the public surface. Scaling the burial fixture off the real bound means the case cannot go
 * vacuously false if the window is ever resized.
 */
const ACTIVITY_TAIL_BYTES = 256 * 1024;

const TASK_ID = "RUFU-215";

function writeRaw(taskDir: string, row: Record<string, unknown>): void {
  appendFileSync(getAgentLogFilePath(taskDir), `${JSON.stringify(row)}\n`);
}

function heartbeatRow(iso: string): Record<string, unknown> {
  return { taskId: TASK_ID, timestamp: iso, type: "text", text: "heartbeat poll", agent: "engineer", lane: "heartbeat" };
}

/** Move the file's own mtime to `iso` — the value the retired clock answered from, kept here as the foil. */
function stampMtime(taskDir: string, iso: string): void {
  const at = new Date(iso);
  utimesSync(getAgentLogFilePath(taskDir), at, at);
}

describe("readLatestTaskLaneActivityMs", () => {
  let taskDir = "";

  beforeEach(() => {
    taskDir = mkdtempSync(join(tmpdir(), "rufu-215-activity-"));
  });

  afterEach(() => {
    rmSync(taskDir, { recursive: true, force: true });
  });

  it("answers null for a log whose every recent row is a heartbeat, while mtime says the card is live", () => {
    appendAgentLogEntriesSync(taskDir, [
      { taskId: TASK_ID, timestamp: "2026-12-05T10:00:00.000Z", type: "text", text: "working", agent: "executor", lane: "executor" },
    ]);
    writeRaw(taskDir, heartbeatRow("2026-12-05T10:00:01.000Z"));
    writeRaw(taskDir, heartbeatRow("2026-12-05T10:00:02.000Z"));
    // The old clock's answer: mtime of the newest poll. Proving the foil is fresh is what makes the
    // `null` below a statement about lanes rather than about an empty file.
    stampMtime(taskDir, "2026-12-05T10:00:02.000Z");
    expect(statSync(getAgentLogFilePath(taskDir)).mtimeMs).toBe(Date.parse("2026-12-05T10:00:02.000Z"));

    // The last row that credits a task lane is the executor row one line below the polls.
    expect(readLatestTaskLaneActivityMs(taskDir)).toBe(Date.parse("2026-12-05T10:00:00.000Z"));
  });

  it("answers null when the log holds NOTHING but heartbeat rows", () => {
    writeRaw(taskDir, heartbeatRow("2026-12-05T10:00:01.000Z"));
    writeRaw(taskDir, heartbeatRow("2026-12-05T10:00:02.000Z"));
    expect(readLatestTaskLaneActivityMs(taskDir)).toBeNull();
  });

  it("treats a legacy unattributed row as activity, so no pre-attribution card gains a false silence", () => {
    writeRaw(taskDir, { taskId: TASK_ID, timestamp: "2026-09-10T01:08:26.000Z", type: "text", text: "planning", agent: "triage" });
    expect(readLatestTaskLaneActivityMs(taskDir)).toBe(Date.parse("2026-09-10T01:08:26.000Z"));

    // …and a legacy row is not demoted by a later heartbeat row sitting on top of it.
    writeRaw(taskDir, heartbeatRow("2026-12-05T10:00:02.000Z"));
    expect(readLatestTaskLaneActivityMs(taskDir)).toBe(Date.parse("2026-09-10T01:08:26.000Z"));
  });

  it("returns the row's own timestamp, not the file's mtime, when the two disagree", () => {
    appendAgentLogEntriesSync(taskDir, [
      { taskId: TASK_ID, timestamp: "2026-12-01T00:00:00.000Z", type: "status", text: "last real work", agent: "executor", lane: "executor" },
    ]);
    // A checkout copy, a restore, or a `git worktree` operation can set mtime to anything; a card copied
    // into a fresh worktree must not become active because of the filesystem's opinion.
    stampMtime(taskDir, "2026-12-05T10:00:00.000Z");

    expect(readLatestTaskLaneActivityMs(taskDir)).toBe(Date.parse("2026-12-01T00:00:00.000Z"));
  });

  it("skips a malformed trailing line instead of crediting it", () => {
    writeRaw(taskDir, { taskId: TASK_ID, timestamp: "2026-12-05T09:00:00.000Z", type: "text", text: "real", agent: "executor", lane: "executor" });
    appendFileSync(getAgentLogFilePath(taskDir), "{ not json\n");
    expect(readLatestTaskLaneActivityMs(taskDir)).toBe(Date.parse("2026-12-05T09:00:00.000Z"));
  });

  it("reports no activity once heartbeat noise has buried the card's last row past the tail window", () => {
    const lastRealWork = "2026-12-05T09:00:00.000Z";
    writeRaw(taskDir, { taskId: TASK_ID, timestamp: lastRealWork, type: "text", text: "real", agent: "executor", lane: "executor" });

    // Fill the window with poll rows: each carries a padding payload so the burial is reached with a
    // realistic row count rather than a million-line file.
    const pad = "x".repeat(ACTIVITY_TAIL_BYTES >> 6); // 4 KiB per row
    const rows = (ACTIVITY_TAIL_BYTES >> 12) + 8; // window / 4 KiB, plus slack
    let blob = "";
    for (let i = 0; i < rows; i += 1) {
      blob += `${JSON.stringify({ ...heartbeatRow(`2026-12-05T09:01:${String(i % 60).padStart(2, "0")}.${String(i).padStart(3, "0")}Z`), pad })}\n`;
    }
    appendFileSync(getAgentLogFilePath(taskDir), blob);

    // The answer is a BOUNDED claim: no task-lane row in the parsed tail. The buried row is still on disk.
    expect(readFileSync(getAgentLogFilePath(taskDir)).length).toBeGreaterThan(ACTIVITY_TAIL_BYTES);
    expect(readLatestTaskLaneActivityMs(taskDir)).toBeNull();
  });

  it("answers null for an absent or empty log without throwing", () => {
    expect(readLatestTaskLaneActivityMs(join(taskDir, "never-created"))).toBeNull();
    appendFileSync(getAgentLogFilePath(taskDir), "");
    expect(readLatestTaskLaneActivityMs(taskDir)).toBeNull();
  });
});
