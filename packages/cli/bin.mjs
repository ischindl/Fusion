#!/usr/bin/env node

import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageDir = dirname(fileURLToPath(import.meta.url));
const distEntry = resolve(packageDir, "dist", "bin.js");
const skillsGetEntry = resolve(packageDir, "dist", "skills-get-bin.js");

function isSkillsGetInvocation(argv) {
  const cleanedArgs = [];
  let hasProjectFlag = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    // Global terminal flags and invalid global flag forms retain full CLI parsing.
    if (arg === "--version" || arg === "-v" || arg === "--help" || arg === "-h") return false;
    if (arg === "--quiet" || arg === "-q" || arg === "--skip-onboarding") continue;
    if (arg === "--project" || arg === "-P") {
      const projectName = argv[index + 1];
      if (hasProjectFlag || !projectName || projectName.startsWith("-")) return false;
      hasProjectFlag = true;
      index += 1;
      continue;
    }
    cleanedArgs.push(arg);
  }
  return cleanedArgs[0] === "skills" && cleanedArgs[1] === "get";
}

const selectedEntry = isSkillsGetInvocation(globalThis.process.argv.slice(2))
  ? skillsGetEntry
  : distEntry;

try {
  await access(selectedEntry, constants.F_OK);
} catch {
  globalThis.console.error(
    `Fusion CLI build output is missing at ${selectedEntry}. Run \`pnpm build\` before invoking this source checkout.`,
  );
  globalThis.process.exit(1);
}

/*
 * FNXC:BuildSourceStamp 2026-12-17-12:52 (RUFU-1184):
 * Prove the bundle about to execute was built from this checkout's HEAD. The probe runs AFTER the
 * existence guard (an absent bundle keeps its byte-identical refusal) and BEFORE the import (the
 * notice must precede any behaviour the stale bundle would have). It is advisory by design (D2):
 * one stderr line on a proven mismatch, the entry runs regardless, stdout and exit codes are
 * untouched, and --version/-v/--help/-h skip the probe entirely (D6). A probe module that cannot
 * even load is silence, never a refusal.
 */
try {
  const { reportLauncherBuildStamp } = await import("./launcher-build-stamp.mjs");
  reportLauncherBuildStamp({
    entryPath: selectedEntry,
    argv: globalThis.process.argv.slice(2),
  });
} catch {
  // Unknown provenance is silence (D3); the entry must never be broken by the probe.
}

/*
 * FNXC:CliAwaitLiveness 2026-08-11-09:17:
 * Retain top-level await so an unsettled CLI completion remains Node's loud,
 * non-zero diagnostic rather than a silent partial success. FN-8954 fixes the
 * awaited QMD child liveness at its source; this shim must not force exit 0,
 * which would truncate `serve`, `dashboard`, or `daemon` as well.
 */
await import(pathToFileURL(selectedEntry).href);
