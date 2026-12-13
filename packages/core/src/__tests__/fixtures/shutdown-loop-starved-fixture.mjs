#!/usr/bin/env node
/*
FNXC:BoundedShutdown 2026-12-13-03:40 (RUFU-928):
Symptom-verification fixture for the case NO in-process ceiling can survive: a child that traps
SIGTERM and then blocks its own event loop in a synchronous spin. While the loop is starved, no JS
timer can fire - not the shutdown budget, not a hard-exit watchdog - so the only exit that works is
an outside SIGKILL from a supervisor whose own loop is not starved. That is why the escalation
authority lives in the supervisor, not in the victim.

Args: <pidFile>
Env:  FUSION_FIXTURE_STARVE_MS (default 3000) - how long the synchronous spin lasts after SIGTERM.

On SIGTERM (first signal): trap, then spin the event loop synchronously for the spin window. After
the spin the trap still holds, so the process stays alive; a second signal is trapped the same way
without re-spinning. No mocks, no mock clocks.
*/
import { writeFileSync } from "node:fs";

const pidFile = process.argv[2];
if (pidFile) {
  writeFileSync(pidFile, String(process.pid), "utf8");
}

const spinMs = Number(process.env.FUSION_FIXTURE_STARVE_MS ?? 3000);
let starved = false;

process.on("SIGTERM", () => {
  if (starved) return;
  starved = true;
  // A synchronous spin: the event loop cannot run timers, so any in-process ceiling is deaf here.
  const end = Date.now() + spinMs;
  while (Date.now() < end) {
    // burn the clock
  }
});

process.stdout.write(`${process.pid}\n`);
setInterval(() => {}, 1_000);