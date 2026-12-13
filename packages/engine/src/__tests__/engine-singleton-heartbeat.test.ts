/**
 * RUFU-1185 — the engine singleton holder publishes a heartbeat where a board process can reach it.
 *
 * The measured 2026-11-23 defect: a `--no-engine` board answered `engine.available:false` for over
 * 45 minutes while the engine answered 200 on its own health endpoint and kept working, because the
 * board's only evidence was a loopback address recomputed from `os.tmpdir()` — env-derived, so two
 * launchers of the same project can resolve or see DIFFERENT addresses. The project working
 * directory is the one path both processes provably agree on (`.fusion/engine.lock` already lives
 * there), so the holder publishes `<workingDir>/.fusion/engine-heartbeat.json` naming the address it
 * ACTUALLY bound, re-written on its own interval, and retires it on release.
 *
 * The contract asserted here:
 *   - the file appears on acquire with the bound address, the project id, and a parseable instant;
 *   - a hostile filesystem (an injected throwing writer) still yields a successful acquisition with
 *     the singleton held — a visibility artifact must never abort an engine start nor fold into
 *     EngineAlreadyRunningError (RUFU-397's classification invariant);
 *   - a refreshed record's `at` advances, which is what lets a reader judge liveness by freshness;
 *   - `release()` removes the file AND stops the refresh timer, so the flag falls on its own when
 *     the engine dies (asserted by advancing timers past the interval after release and proving no
 *     rewrite landed — an explicit await of the release promise, never a wall-clock sleep).
 */
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireEngineSingleton,
  computeEngineHeartbeatPath,
  computeEngineSocketPath,
  EngineAlreadyRunningError,
  readEngineHeartbeatFile,
  type EngineSingletonLock,
} from "../project/engine-singleton-lock.js";

const UPDATE_MS = 10_000;

function uniqueProjectId(label: string): string {
  return `proj_${label}_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

describe("engine singleton heartbeat (RUFU-1185)", () => {
  let workDir: string;
  let acquired: EngineSingletonLock[];

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "fusion-engine-heartbeat-test-"));
    acquired = [];
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const lock of acquired) {
      await lock.release().catch(() => {});
    }
    rmSync(workDir, { recursive: true, force: true });
  });

  it("places the heartbeat at <workingDir>/.fusion/engine-heartbeat.json", () => {
    expect(computeEngineHeartbeatPath(workDir)).toBe(join(workDir, ".fusion", "engine-heartbeat.json"));
  });

  it("publishes the heartbeat on acquire, naming the address the owner actually bound", async () => {
    const id = uniqueProjectId("publish");
    const path = computeEngineHeartbeatPath(workDir);
    expect(existsSync(path)).toBe(false);

    const lock = await acquireEngineSingleton(id, workDir);
    acquired.push(lock);

    expect(existsSync(path)).toBe(true);
    const record = readEngineHeartbeatFile(workDir);
    expect(record).not.toBeNull();
    expect(record!.projectId).toBe(id);
    expect(record!.pid).toBe(process.pid);
    expect(record!.socketPath).toBe(computeEngineSocketPath(id));
    expect(record!.tmpdir).toBe(tmpdir());
    expect(Number.isFinite(Date.parse(record!.at))).toBe(true);
    expect(record!.atSource).toBe("record");
  });

  it("still acquires and holds the singleton when the heartbeat writer is hostile", async () => {
    const id = uniqueProjectId("hostile");
    const lock = await acquireEngineSingleton(id, workDir, () => {}, {
      heartbeatWriter: () => {
        throw new Error("ENOSPC: no space left on device");
      },
    });
    acquired.push(lock);

    // The acquisition succeeded: no EngineStartupEnvironmentError, no abort. The singleton is held —
    // a second acquire for the same project is refused as EngineAlreadyRunningError, which is
    // POSITIVE evidence and must stay honest (RUFU-397).
    await expect(acquireEngineSingleton(id, workDir)).rejects.toBeInstanceOf(EngineAlreadyRunningError);
    // release() does not throw out of a failed publish either.
    await expect(lock.release()).resolves.toBeUndefined();
  });

  it("refreshes the record's `at` on its own interval", async () => {
    vi.useFakeTimers();
    const id = uniqueProjectId("refresh");
    const lock = await acquireEngineSingleton(id, workDir);
    acquired.push(lock);

    const first = readEngineHeartbeatFile(workDir)!;
    await vi.advanceTimersByTimeAsync(UPDATE_MS + 1_000);
    const second = readEngineHeartbeatFile(workDir)!;

    expect(Date.parse(second.at)).toBeGreaterThan(Date.parse(first.at));
  });

  it("removes the file and stops the refresh timer on release", async () => {
    vi.useFakeTimers();
    const id = uniqueProjectId("release");
    const lock = await acquireEngineSingleton(id, workDir);
    const path = computeEngineHeartbeatPath(workDir);

    // Explicit await of the release promise — never a wall-clock sleep.
    await lock.release();
    expect(existsSync(path)).toBe(false);

    // No live timer: advancing well past the refresh interval must not rewrite the file. This is the
    // assertion that the flag can fall on its own — a leaked timer would resurrect a dead holder's
    // heartbeat and keep the board's "engine offline" lie alive.
    await vi.advanceTimersByTimeAsync(UPDATE_MS * 3);
    expect(existsSync(path)).toBe(false);
    expect(readEngineHeartbeatFile(workDir)).toBeNull();
  });

  it("reader fails closed on malformed, project-less, and missing files, and falls back to mtime", () => {
    const dir = join(workDir, "case-a");
    mkdirSync(join(dir, ".fusion"), { recursive: true });

    // Missing file.
    expect(readEngineHeartbeatFile(join(workDir, "case-missing"))).toBeNull();

    // Malformed JSON.
    writeFileSync(join(dir, ".fusion", "engine-heartbeat.json"), "{not json");
    expect(readEngineHeartbeatFile(dir)).toBeNull();

    // Valid JSON but no usable projectId.
    writeFileSync(join(dir, ".fusion", "engine-heartbeat.json"), JSON.stringify({ at: new Date().toISOString() }));
    expect(readEngineHeartbeatFile(dir)).toBeNull();

    // Unparseable `at` falls back to the file mtime, marked as such.
    const fallbackDir = join(workDir, "case-b");
    mkdirSync(join(fallbackDir, ".fusion"), { recursive: true });
    writeFileSync(
      join(fallbackDir, ".fusion", "engine-heartbeat.json"),
      JSON.stringify({ projectId: "proj_mtime", at: "not-a-date" }),
    );
    const fallback = readEngineHeartbeatFile(fallbackDir);
    expect(fallback).not.toBeNull();
    expect(fallback!.atSource).toBe("file-mtime");
    expect(Number.isFinite(Date.parse(fallback!.at))).toBe(true);

    // The raw bytes stay untouched by the read.
    expect(readFileSync(join(fallbackDir, ".fusion", "engine-heartbeat.json"), "utf-8")).toContain("proj_mtime");
  });
});