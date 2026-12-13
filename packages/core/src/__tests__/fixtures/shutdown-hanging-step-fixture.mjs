#!/usr/bin/env node
/*
FNXC:BoundedShutdown 2026-12-13-03:40 (RUFU-928):
Symptom-verification fixture for the graceful-shutdown hang. This is the EXACT shape the production
teardown had: a registered SIGTERM listener (which SUPPRESSES Node's default signal death) that then
awaits a promise that never settles. Measured 2026-11-10: three SIGTERMs to a loaded dashboard
(22 minutes, over 150 s, over 90 s) all needed an external SIGKILL.

Args: <rootDir> <pidFile>
- Writes one `requested` journal row under <rootDir>/.fusion/logs/ (the journal the supervisor reads
  back at escalation), then prints its pid on stdout and keeps a keepalive interval so the process
  is alive but otherwise idle until signalled.
- On SIGTERM: traps and awaits the never-settling promise. The process must NOT exit; only the
  supervisor's external SIGKILL ends it.
No mocks, no mock clocks: the assertions around this fixture use real elapsed time.
*/
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const rootDir = process.argv[2];
const pidFile = process.argv[3];
if (pidFile) {
  writeFileSync(pidFile, String(process.pid), "utf8");
}

if (rootDir) {
  const logDir = join(rootDir, ".fusion", "logs");
  mkdirSync(logDir, { recursive: true });
  appendFileSync(
    join(logDir, "shutdown-journal.jsonl"),
    `${JSON.stringify({
      phase: "requested",
      pid: process.pid,
      at: new Date().toISOString(),
      launchShape: "dashboard",
      budgetMs: Number(process.env.FUSION_SHUTDOWN_BUDGET_MS ?? 10000),
    })}\n`,
    "utf8",
  );
}

process.on("SIGTERM", () => {
  // The unbounded await: a promise that never settles, awaited inside the trapped handler. This is
  // the shape that kept the measured production process alive for 22 minutes.
  void (async () => {
    await new Promise(() => {});
  })();
});

process.stdout.write(`${process.pid}\n`);
setInterval(() => {}, 1_000);