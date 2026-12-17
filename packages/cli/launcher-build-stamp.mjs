/*
FNXC:BuildSourceStamp 2026-12-17-12:52 (RUFU-1184):
The launcher's read side of the source-vs-artifact proof: prove that the bundle about to execute
was built from THIS checkout's HEAD, in one bounded git read, on every entry.

Why this exists: a source checkout used to be able to run a bundle written weeks before its HEAD
with zero signal. The sibling guards answer different questions and are not restated here -
`scripts/verify-build-output.mjs` proves an artifact exists, is non-empty, carries an
operator-named marker, and postdates the build that wrote it; `packages/core/src/build-provenance.ts`
measures the LOADED artifact's mtime against HEAD committer time for the two long-running boot
lanes. This module's claim is the one nobody owned: "the bundle I am about to execute names the
source commit it was built from, and that commit is this checkout's HEAD".

The silence rules are the contract, and unknown is always silence (D3):
- No stamp marker in the bundle bytes      -> `no-marker`, silent, no git spawn.
- Stamp with `sourceCommit=null`           -> `source-commit-null`, silent, no git spawn. The
  build-side D4 rule: a git-less build host stamps null on purpose; accusing it would be wrong
  AND a rebuild planner that treated it as missing would loop forever.
- No `.git` at the proven workspace root   -> `not-a-checkout`, silent, ZERO git spawns. This is
  the published-install branch: a package under node_modules has no Fusion history to compare
  against, and a git probe there would answer the HOST repository.
- Git failure or timeout                   -> `git-failed` / `git-timeout`, silent.
- Only a proven mismatch (`drift`) prints  -> one stderr line carrying the class token, BOTH
  40-hex stamps, and the remedy `pnpm build`.

The notice is advisory, never a refusal (D2): the entry still runs, stdout and exit codes are
untouched, and nothing is memoized, cached, or persisted (D5) - the probe recomputes every
process from two bounded reads and a fresh state is the only state it is allowed to have.
`FUSION_SKIP_BUILD_ARTIFACT_CHECK` gates the BOOT artifact checks in scripts/ and is deliberately
not widened here: this probe protects the bundle an agent is executing, not a dashboard boot.

This module is PUBLISHED (listed in packages/cli/package.json `files`) and must stay self-contained:
zero imports beyond `node:*`, because it loads before any bundle exists and in trees where no
workspace package is installed.
*/

import { spawnSync } from "node:child_process";
import { Buffer } from "node:buffer";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join, resolve as pathResolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/**
 * The one marker literal, mirrored from `scripts/lib/build-source-stamp.mjs`. The duplication is
 * deliberate: this module is published and standalone, so it cannot import the build-side module;
 * `scripts/__tests__/cli-launcher-published-surface.test.mjs` pins the two bodies together.
 */
export const FUSION_BUILD_STAMP_MARKER = "fusion-build-stamp";

/**
 * The greppable class token of the drift notice, in the `STALE_BINARY_SCHEMA_CLASS` style. Tests
 * assert on this token plus the two shas plus the remedy word, never on the sentence's prose.
 */
export const LAUNCHER_STALE_BUNDLE_STAMP_CLASS = "stale-bundle-source-stamp";

/**
 * The root workspace manifest name that proves a directory tree is a Fusion source checkout.
 * THIRD mirrored body of the ownership rule (with `FUSION_WORKSPACE_PACKAGE_NAME` in
 * `packages/core/src/build-provenance.ts` and `resolveFusionSourceWorkspaceRoot()` in
 * `packages/cli/src/commands/dashboard.ts`): the launcher cannot import @fusion/core before the
 * possibly-stale bundle is loaded, so it re-declares the rule. The pinning test holds the three
 * in step; a future change to one rule must be made to the others.
 */
export const FUSION_WORKSPACE_PACKAGE_NAME = "fusion-workspace";

/** Same walk bound as the core mirror: the ownership probe must not climb forever. */
const WORKSPACE_WALK_MAX_LEVELS = 10;

/** Bytes of head window the stamp claim needs; the banner line is far below this. */
const STAMP_HEAD_WINDOW_BYTES = 8 * 1024;

/** Per-subprocess bound for the single HEAD read. A CLI entry must never wait on a wedged git. */
const LAUNCHER_GIT_TIMEOUT_MS = 2_000;

const HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/;

/** The directory this published module lives in; the ownership probe anchors on it, not on cwd. */
const launcherDir = dirname(fileURLToPath(import.meta.url));

/**
 * Decide whether a directory tree is a Fusion source workspace, walking up from `startDir`.
 * Mirrors `resolveFusionWorkspaceRoot` in `packages/core/src/build-provenance.ts`: BOTH signals
 * required - a `pnpm-workspace.yaml` AND a root `package.json` whose parsed name is exactly
 * `fusion-workspace`. An unparseable manifest proves nothing, so the walk stops there.
 *
 * @param {string} startDir
 * @param {{ existsSync?: (p: string) => boolean, readFileSync?: (p: string, enc: string) => string }} [seams]
 * @returns {string|null}
 */
export function resolveLauncherWorkspaceRoot(startDir, seams = {}) {
  const exists = seams.existsSync ?? ((p) => {
    try {
      return statSync(p) !== null;
    } catch {
      return false;
    }
  });
  const read = seams.readFileSync ?? defaultReadManifest;
  try {
    let dir = pathResolve(startDir);
    for (let depth = 0; depth < WORKSPACE_WALK_MAX_LEVELS; depth += 1) {
      if (exists(join(dir, "pnpm-workspace.yaml"))) {
        try {
          const pkg = JSON.parse(read(join(dir, "package.json"), "utf8"));
          return pkg?.name === FUSION_WORKSPACE_PACKAGE_NAME ? dir : null;
        } catch {
          return null;
        }
      }
      const parent = pathResolve(dir, "..");
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    // Best-effort ownership probe; it must never throw into a CLI entry.
  }
  return null;
}

function defaultReadManifest(p, enc) {
  return readFileSync(p, enc);
}

/**
 * True when argv carries a standalone quiet flag (`--version`, `-v`, `--help`, `-h`).
 *
 * FNXC:BuildSourceStamp 2026-12-17-12:52 (RUFU-1184) (D6): these flags skip the PROBE entirely,
 * not merely the notice, so the quiet paths stay byte-identical AND pay no added cost. The
 * semantics mirror the early `return false` inside `isSkillsGetInvocation`'s argv loop in
 * `packages/cli/bin.mjs` - there is no exported version/help helper in this repo and none may be
 * invented, so this predicate mirrors that loop's token semantics instead.
 *
 * @param {string[]} argv
 * @returns {boolean}
 */
export function isQuietCliArgv(argv) {
  if (!Array.isArray(argv)) return false;
  for (const arg of argv) {
    if (arg === "--version" || arg === "-v" || arg === "--help" || arg === "-h") return true;
  }
  return false;
}

/**
 * Parse the stamp fields back out of text containing the marker. Mirrors the build-side parser in
 * `scripts/lib/build-source-stamp.mjs`; the round-trip test pins the two bodies together.
 *
 * @param {string} text
 * @returns {{ sourceCommit: string|null, builtAt: string }|null}
 */
export function parseBuildStamp(text) {
  if (typeof text !== "string") return null;
  const index = text.indexOf(FUSION_BUILD_STAMP_MARKER);
  if (index === -1) return null;
  const window = text.slice(index, index + 256);
  const commitMatch = window.match(/sourceCommit=([0-9a-f]{40}|null)\b/);
  const builtAtMatch = window.match(/builtAt=(\S+)/);
  if (!commitMatch || !builtAtMatch) return null;
  const sourceCommit = commitMatch[1] === "null" ? null : commitMatch[1];
  return { sourceCommit, builtAt: builtAtMatch[1] };
}

/**
 * Bounded head read of one bundle file: at most `maxBytes` from the start. `null` on any failure.
 *
 * @param {string} absPath
 * @param {number} [maxBytes]
 * @returns {string|null}
 */
export function readStampHeadWindow(absPath, maxBytes = STAMP_HEAD_WINDOW_BYTES) {
  try {
    const size = statSync(absPath).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    const fd = openSync(absPath, "r");
    try {
      readSync(fd, buffer, 0, length, 0);
    } finally {
      closeSync(fd);
    }
    return buffer.toString("utf8");
  } catch {
    return null;
  }
}

/**
 * The pure verdict rule. Every input is injectable so tests drive the whole decision ladder
 * without a repository, a real git, or real bundles.
 *
 * @param {object} options
 * @param {string} options.entryPath  The selected bundle the entry is about to import.
 * @param {string[]} [options.argv]   The CLI argv (quiet flags skip the probe).
 * @param {string} [options.workspaceRoot]  Proven workspace root; resolved when omitted.
 * @param {(cwd: string, timeoutMs: number) => string|null} [options.runGit]
 *   One `git rev-parse HEAD` read; returns the 40-hex sha or null for ANY failure.
 * @param {(p: string) => boolean} [options.gitDirExists]
 * @param {(p: string, maxBytes: number) => string|null} [options.readWindow]
 * @returns {{ verdict: string, stampedCommit?: string|null, headCommit?: string|null }}
 */
export function evaluateLauncherBuildStamp(options) {
  const {
    entryPath,
    argv = [],
    runGit = defaultRunGitHead,
    gitDirExists = defaultGitDirExists,
    readWindow = readStampHeadWindow,
  } = options;

  // (1) Quiet flags skip the probe entirely (D6): no reads, no spawns, no output.
  if (isQuietCliArgv(argv)) return { verdict: "skipped-quiet" };

  // (2) Ownership before anything else: an unprovable tree is never accused (D3). An explicitly
  // passed `null` is a decided "unprovable" and must not fall through to a real walk (the `??`
  // trap: null is nullish), while an omitted root resolves from this module's own location.
  const workspaceRoot = "workspaceRoot" in options
    ? options.workspaceRoot
    : resolveLauncherWorkspaceRoot(launcherDir);
  if (!workspaceRoot) return { verdict: "not-a-checkout" };

  // (3) The bundle itself. Unreadable entry = unknown = silence.
  const headText = readWindow(entryPath, STAMP_HEAD_WINDOW_BYTES);
  if (headText === null) return { verdict: "unreadable-entry" };

  // (4) No marker = the bundle was not built by a stamping build = unprovable = silence.
  const stamp = parseBuildStamp(headText);
  if (stamp === null) return { verdict: "no-marker" };

  // (5) A recorded null commit is a fact, not a mismatch (D4): silence, and NO git spawn -
  // comparing null against a HEAD would invent an accusation the build never claimed.
  if (stamp.sourceCommit === null) return { verdict: "source-commit-null" };

  // (6) No `.git` at the proven root = published-install shape = silence with ZERO spawns.
  // A git probe here would answer the HOST repository's HEAD, which is not Fusion's history.
  if (!gitDirExists(join(workspaceRoot, ".git"))) return { verdict: "not-a-checkout" };

  // (7) Exactly ONE bounded HEAD read (AC3). Failure or timeout is unknown, never drift.
  const headCommit = runGit(workspaceRoot, LAUNCHER_GIT_TIMEOUT_MS);
  if (headCommit === null) return { verdict: "git-failed" };
  if (!HEAD_SHA_PATTERN.test(headCommit)) return { verdict: "git-failed" };

  // (8) The only loud verdict: a proven mismatch between the stamped commit and the live HEAD.
  return headCommit === stamp.sourceCommit
    ? { verdict: "match", stampedCommit: stamp.sourceCommit, headCommit }
    : { verdict: "drift", stampedCommit: stamp.sourceCommit, headCommit };
}

/** Default git seam: one `git rev-parse HEAD`, synchronous, time-boxed, no shell. Never throws. */
function defaultRunGitHead(cwd, timeoutMs) {
  try {
    const result = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd,
      timeout: timeoutMs,
      encoding: "utf8",
      windowsHide: true,
    });
    if (result.status !== 0 || typeof result.stdout !== "string") return null;
    return result.stdout.trim();
  } catch {
    return null;
  }
}

function defaultGitDirExists(p) {
  try {
    const st = statSync(p);
    return st.isDirectory() || st.isFile();
  } catch {
    return false;
  }
}

/**
 * The operator-visible drift line. Carries the class token, BOTH full 40-hex stamps, and the
 * remedy word `pnpm build`; asserted on those, never on prose. One line, stderr only.
 *
 * @param {{ stampedCommit: string, headCommit: string }} stamps
 * @returns {string}
 */
export function formatDriftNotice({ stampedCommit, headCommit }) {
  return (
    `[${LAUNCHER_STALE_BUNDLE_STAMP_CLASS}] Fusion CLI bundle was built from source commit ` +
    `${stampedCommit} but this checkout is at ${headCommit} - run pnpm build to rebuild the CLI bundle.`
  );
}

/**
 * The entry-time probe used by `packages/cli/bin.mjs`. Never throws, never exits, never writes to
 * stdout: a proven drift prints ONE stderr line and the entry runs regardless (D2).
 *
 * @param {object} options
 * @param {string} options.entryPath
 * @param {string[]} [options.argv]
 * @param {(message: string) => void} [options.writeStderr]
 * @param {Parameters<typeof evaluateLauncherBuildStamp>[0]} [seams]  Test seams.
 * @returns {{ verdict: string }}
 */
export function reportLauncherBuildStamp(options) {
  const { entryPath, argv = [], writeStderr = defaultWriteStderr, ...seams } = options;
  try {
    const result = evaluateLauncherBuildStamp({ entryPath, argv, ...seams });
    if (result.verdict === "drift") {
      writeStderr(`${formatDriftNotice(result)}\n`);
    }
    return { verdict: result.verdict };
  } catch {
    // The probe is advisory; a probe that somehow throws must never break the CLI entry.
    return { verdict: "probe-error" };
  }
}

function defaultWriteStderr(message) {
  try {
    process.stderr.write(message);
  } catch {
    // A dead stderr channel is still silence, never a refusal.
  }
}