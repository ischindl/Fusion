/*
FNXC:BuildIdentity 2026-12-10-20:15:
The operator asked to see, at a glance in the board footer, WHICH build the UI process and the engine
process are actually running — "mali by byt vzdy rovnake ale pre istotu". A deployed process cannot be
asked its own git SHA by querying disk later: a redeploy rebuilds `dist/` under a running process, so a
read taken at request time describes the NEW bytes while the process still executes the OLD ones. The
identity of a process is therefore read ONCE per process (at first use, cached including a null result)
from the build stamp its own artifact tree carries, and every consumer quotes that cached value.

The stamp itself is the dashboard build's `version.json` (`<git-short-sha>-<content-hash>`), written by
`packages/dashboard/vite.config.ts` at build time and copied into the CLI bundle's `dist/client/`. Both
production processes (`fn dashboard` board and the `fn serve` engine host) run the same bundled artifact,
so the same resolution order finds their own stamp: FUSION_CLIENT_DIR override, then next to
`process.execPath` (compiled binary), then the bundled layout (`__dirname/../client`, i.e.
`packages/cli/dist/client`), then the source-dev layout (`packages/dashboard/dist/client`).

The engine half publishes an `engine-build-info.json` file next to its singleton lock
(`<workingDir>/.fusion/`) when it acquires the per-project engine singleton and removes it on release.
The file is a published CLAIM by the engine process (pid + build stamp + start time), readable by a
board process on the same filesystem; a board whose engine runs on another machine sees no file and must
report "unknown", never a fabricated SHA. All readers are fail-closed: unreadable, missing, or
unparseable resolve to `null`, which the UI renders as "engine build unknown" rather than a match.
*/

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/*
FNXC:BuildIdentity 2026-12-10-21:20:
This package is built as ESM and bundled into `packages/cli/dist/bin.js`, where a bare `__dirname`
DOES NOT EXIST — the first production run after the first draft of this file crashed engine startup
with `ReferenceError: __dirname is not defined` from inside `acquireEngineSingleton`'s identity
publish (measured in the boot smoke), taking the engine down over a visibility claim. The repo's
established ESM module-directory pattern is `dirname(fileURLToPath(import.meta.url))`
(`packages/core/src/postgres/schema-applier.ts`, `packages/core/src/i18n/app-version.ts`), and in the
bundle `import.meta.url` names `packages/cli/dist/bin.js`, so the bundled client tree is
`<moduleDir>/client`. Resolution is computed lazily inside a try/catch: an identity read must never
throw, in any runtime, about any layout.
*/
function moduleDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

/** Published by the engine singleton holder beside `.fusion/engine.lock`; removed on release. */
export const ENGINE_BUILD_INFO_FILENAME = "engine-build-info.json";

/** What an engine process publishes about itself when it acquires its project's singleton. */
export interface EngineBuildInfo {
  /** The project whose engine singleton this process holds. */
  projectId: string;
  /** The build stamp of the artifact tree this process is running, or null when unresolvable. */
  buildVersion: string | null;
  /** PID of the publishing process. */
  pid: number;
  /** ISO instant when the singleton was acquired (the engine process's own start of duty). */
  startedAt: string;
}

/** Accept only a non-empty string as a build version; everything else is "unknown". */
export function parseBuildVersion(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Read one `version.json` build stamp from a client directory. Fail-closed: a missing, unreadable,
 * or malformed file resolves to null — a liveness/identity answer never becomes a request failure.
 */
export function readBuildVersionFile(clientDir: string): string | null {
  try {
    const raw = readFileSync(join(clientDir, "version.json"), "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return null;
    return parseBuildVersion((parsed as { version?: unknown }).version);
  } catch {
    return null;
  }
}

/**
 * Candidate `version.json` paths for THIS process's artifact tree, in the same order the dashboard
 * server resolves its client directory. Exported for tests only; production callers use
 * {@link resolveProcessBuildVersion}.
 */
export function buildVersionCandidatePaths(): string[] {
  const candidates: string[] = [];
  const envDir = process.env.FUSION_CLIENT_DIR;
  if (envDir && envDir.trim().length > 0) {
    candidates.push(join(envDir, "version.json"));
  }
  // Compiled-binary layout: dist/fn + dist/client/ beside the executable.
  candidates.push(join(dirname(process.execPath), "client", "version.json"));
  try {
    const dir = moduleDir();
    // Bundled runtime: every @fusion/* module is inlined into packages/cli/dist/bin.js, so the
    // module dir IS <cli>/dist and the client tree sits directly beside it.
    candidates.push(join(dir, "client", "version.json"));
    // Source-dev runtime: the module dir is packages/core/src, the client tree is
    // packages/dashboard/dist/client.
    candidates.push(join(dir, "..", "..", "..", "dashboard", "dist", "client", "version.json"));
  } catch {
    // A runtime without import.meta support simply offers fewer candidates; the env override and
    // the execPath candidate still answer, and an unanswered identity is "unknown", never a crash.
  }
  return candidates;
}

let cachedProcessBuildVersion: string | null | undefined;

/**
 * The build stamp of the artifact tree THIS process is running, resolved once per process and cached
 * (a cached null stays null: the process identity does not improve when a later redeploy rebuilds
 * the files under it). Fail-closed like every other reader here.
 */
export function resolveProcessBuildVersion(): string | null {
  if (cachedProcessBuildVersion !== undefined) return cachedProcessBuildVersion;
  for (const candidate of buildVersionCandidatePaths()) {
    const version = readBuildVersionFile(dirname(candidate));
    if (version) {
      cachedProcessBuildVersion = version;
      return version;
    }
  }
  cachedProcessBuildVersion = null;
  return null;
}

/** Test-only: reset the per-process cache so a fixture can be observed. Not for production use. */
export function resetProcessBuildVersionCache(): void {
  cachedProcessBuildVersion = undefined;
}

/**
 * Publish this process's engine identity beside the singleton lock. Best-effort by contract: a
 * failure to write never blocks engine acquisition — the file is a visibility claim, and a missing
 * claim renders as "engine build unknown", while a failed publish must not take the engine down.
 */
export function writeEngineBuildInfoFile(workingDir: string, projectId: string): EngineBuildInfo | null {
  // The whole body is inside the guard: the identity stamp resolution is best-effort too. A crash
  // here would take engine startup down over a visibility claim (measured 2026-12-10), so nothing
  // this function does may throw — "unpublished" is the honest failure, and the UI renders it.
  try {
    const info: EngineBuildInfo = {
      projectId,
      buildVersion: resolveProcessBuildVersion(),
      pid: process.pid,
      startedAt: new Date().toISOString(),
    };
    const fusionDir = join(workingDir, ".fusion");
    mkdirSync(fusionDir, { recursive: true });
    writeFileSync(join(fusionDir, ENGINE_BUILD_INFO_FILENAME), `${JSON.stringify(info)}\n`);
    return info;
  } catch {
    return null;
  }
}

/** Read a published engine identity file. Fail-closed: anything unusable is null ("unknown"). */
export function readEngineBuildInfoFile(workingDir: string): EngineBuildInfo | null {
  try {
    const raw = readFileSync(join(workingDir, ".fusion", ENGINE_BUILD_INFO_FILENAME), "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.pid !== "number" || !Number.isFinite(record.pid)) return null;
    return {
      projectId: typeof record.projectId === "string" ? record.projectId : "",
      buildVersion: parseBuildVersion(record.buildVersion),
      pid: record.pid,
      startedAt: typeof record.startedAt === "string" ? record.startedAt : "",
    };
  } catch {
    return null;
  }
}

/** Remove the published identity on singleton release. Best-effort; a stale file is still readable. */
export function removeEngineBuildInfoFile(workingDir: string): void {
  try {
    unlinkSync(join(workingDir, ".fusion", ENGINE_BUILD_INFO_FILENAME));
  } catch {
    // Missing or unremovable: nothing to do. A stale file describes the last engine that held the
    // lock; the board corroborates liveness separately and reports what it can prove.
  }
}