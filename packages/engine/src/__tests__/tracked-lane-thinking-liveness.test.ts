/*
FNXC:ThinkingLiveness 2026-12-14-05:30 (RUFU-1242):
Structural ratchet (code-construct guard, the assistant-text-capture-fidelity.test.ts pattern):
every non-test engine file that registers a session with StuckTaskDetector.trackTask must also
call recordLiveness, so "fixed in one lane only" cannot come back. A tracked lane without the
liveness call is exactly the shape that killed reasoning-first sessions with reason=inactivity
while the provider streamed thinking deltas.

The guard reads source text and asserts a code construct (the call site exists); it never asserts
a comment. Untracked lanes are deliberately absent from the expected set: merger, reviewer,
heartbeat, workflow-step, verification-fix, index.ts, and the dashboard chat/planning lanes never
call trackTask, so a recordLiveness call there would claim coverage that does not exist.
*/
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ENGINE_SRC = fileURLToPath(new URL("..", import.meta.url)); // trailing separator included

/** Files containing a `.trackTask(` registration call (the substring excludes `untrackTask`). */
const TRACK_TASK_CALL = /\.trackTask\(/;
const RECORD_LIVENESS_CALL = /recordLiveness\(/;

/**
 * The tracked lanes as of RUFU-1242. A NEW tracked lane must be added here in the same change
 * that wires its recordLiveness call; a tracked lane missing the call fails this ratchet.
 */
const EXPECTED_TRACKED_LANES = [
  "triage.ts",
  "executor/run-implementation.ts",
  "execution/step-session-executor.ts",
];

function collectEngineSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "__tests__" || entry === "node_modules") continue;
      out.push(...collectEngineSourceFiles(full));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("tracked-lane thinking liveness ratchet (RUFU-1242)", () => {
  it("every engine file that calls trackTask also calls recordLiveness", () => {
    const files = collectEngineSourceFiles(ENGINE_SRC);
    const tracked = files
      .filter((file) => TRACK_TASK_CALL.test(readFileSync(file, "utf8")))
      .map((file) => file.slice(ENGINE_SRC.length))
      .sort();

    // The discovery itself is pinned: an empty or drifted set would make the ratchet vacuous.
    expect(tracked).toEqual([...EXPECTED_TRACKED_LANES].sort());

    const missing = tracked.filter((rel) => !RECORD_LIVENESS_CALL.test(readFileSync(join(ENGINE_SRC, rel), "utf8")));
    expect(missing, `tracked lane(s) missing a recordLiveness call: ${missing.join(", ")}`).toEqual([]);
  });
});