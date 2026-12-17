/*
FNXC:BuildSourceStamp 2026-12-17-12:52 (RUFU-1184):
A source checkout used to be able to execute a bundle written weeks before its HEAD with zero
signal: `verify:build-output` proves an artifact exists, is non-empty, carries an operator-named
marker, and postdates the build that wrote it - but "built from THIS checkout's HEAD" was never
anyone's claim, so a 134-commit-old bundle was a flawless artifact by every check this repo owned.
This module is the BUILD side of the source-vs-artifact proof: one marker literal, a composer that
emits the stamp as a single-line comment inside the bundle bytes (a sidecar file would be a second
artifact that can be fresh while the bundle is old - the RUFU-565 class), and a parser that
recovers the fields from text.

The stamp rides the tsup banner so all five CLI entries carry it from one banner site. Two honesty
rules, both shared with the launcher's read side:
- A git-less build host still gets a stamp, with `sourceCommit=null`. Absence of a commit is a
  recorded fact, not a failure; a planner that treated every unparseable stamp as missing would
  loop a git-less host through endless rebuilds.
- Git is read through an injected runner so the composer's pure path has no fs side effects and
  tests never need a repository. A failed HEAD read yields `sourceCommit=null` and never fails the
  build.

This is a DIFFERENT claim from `packages/core/src/build-provenance.ts` (artifact mtime vs HEAD
committer time, for the two long-running boot lanes) and from `scripts/lib/build-artifact-guard.mjs`
(existence / marker / mtime-newer-than-build). Here the claim is "the bundle names the source
commit it was built from"; the launcher re-proves that identity against the live HEAD at every
entry. Do not fold the three claims into one opinion.

This module deliberately carries NO shebang: `packages/cli/tsup.config.ts` imports it and tsup's
config loader inlines the file into one script, where a `#!` line lands mid-code and esbuild
refuses the config (measured 2026-12-17: `Syntax error "!"` at the inlined import site).
*/

import { spawnSync } from "node:child_process";
import { closeSync, openSync, readSync, statSync } from "node:fs";

/**
 * The one marker literal shared by the build-side composer, the launcher's read-side parser, and
 * every test that pins them together. Grep this token to find every surface that reads or writes
 * the stamp. It is a new key family on purpose: it must never carry a SCHEMA_BASELINE_VERSION-
 * shaped token, or the schema-applier's stale-binary class would answer for it.
 */
export const FUSION_BUILD_STAMP_MARKER = "fusion-build-stamp";

/** Per-subprocess bound for the default HEAD read. A build must never wait on a wedged git. */
export const BUILD_STAMP_GIT_TIMEOUT_MS = 2_000;

const HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/;

/**
 * Default HEAD reader: `git rev-parse HEAD` at `rootDir`, synchronous and time-boxed.
 * Returns the 40-hex sha, or `null` for ANY failure (no git, not a checkout, timeout, garbage
 * answer). Never throws, never returns error text.
 *
 * @param {string} rootDir
 * @returns {string|null}
 */
export function defaultReadHead(rootDir) {
  try {
    const result = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: rootDir,
      timeout: BUILD_STAMP_GIT_TIMEOUT_MS,
      encoding: "utf8",
      windowsHide: true,
    });
    if (result.status !== 0 || typeof result.stdout !== "string") return null;
    const sha = result.stdout.trim();
    return HEAD_SHA_PATTERN.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Compose the stamp line emitted into the bundle bytes.
 *
 * Shape (single line, so the launcher's bounded head read always finds it):
 *   /* fusion-build-stamp sourceCommit=<40-hex|null> builtAt=<ISO instant> *\/
 *
 * `readHead` is injected; the caller decides what "reading HEAD" means (the tsup banner injects
 * the default git runner bound to the workspace root; tests inject a fixed answer). `builtAt` is
 * injected too so tests are deterministic.
 *
 * @param {object} options
 * @param {() => string|null} [options.readHead]
 * @param {() => Date} [options.now]
 * @returns {string} The stamp comment line.
 */
export function composeBuildStampLine({ readHead = null, now = () => new Date() } = {}) {
  let sourceCommit = null;
  if (typeof readHead === "function") {
    try {
      const sha = readHead();
      if (typeof sha === "string" && HEAD_SHA_PATTERN.test(sha)) sourceCommit = sha;
    } catch {
      sourceCommit = null;
    }
  }
  let builtAt;
  try {
    builtAt = now().toISOString();
  } catch {
    builtAt = new Date(0).toISOString();
  }
  return `/* ${FUSION_BUILD_STAMP_MARKER} sourceCommit=${sourceCommit ?? "null"} builtAt=${builtAt} */`;
}

/**
 * Parse the stamp fields back out of text containing the marker.
 *
 * Returns `{ sourceCommit, builtAt }` where `sourceCommit` is the 40-hex sha or `null`, or
 * `null` when the marker is absent or its fields cannot be recovered. Deliberately tolerant of
 * surrounding text (the marker sits inside a banner among other lines) and strict about the
 * sha shape: anything else is unknown, never a fabricated commit.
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
 * Decide whether one bundle file is missing its stamp, for the build planner's `stamp-missing`
 * reason. Uses a bounded head read (the stamp is the banner's first line, so a small window is
 * the whole claim) rather than materialising multi-megabyte bundles.
 *
 * Unknown is NOT missing: a file whose head cannot be read answers `false` here because the
 * planner's strict direction is a rebuild, and a rebuild of an unreadable file is exactly the
 * right repair - but a stamp with `sourceCommit=null` (a git-less build host) is a recorded fact
 * and must NEVER trigger a rebuild, or a git-less host loops forever (D4).
 *
 * @param {object} options
 * @param {(absPath: string, maxBytes: number) => string|null} [options.readHeadWindow]
 * @returns {{ missing: boolean, stamped: boolean }}
 */
export function evaluateBundleStamp({ absPath, readHeadWindow = defaultReadHeadWindow } = {}) {
  const text = readHeadWindow(absPath, STAMP_HEAD_WINDOW_BYTES);
  if (text === null) return { missing: false, stamped: false };
  const stamp = parseBuildStamp(text);
  if (stamp === null) return { missing: true, stamped: false };
  // A null sourceCommit is a stamp the build DID write; only its commit identity is unknown.
  return { missing: false, stamped: true };
}

/** Bytes of head window the stamp claim needs. The banner line is far below this. */
export const STAMP_HEAD_WINDOW_BYTES = 8 * 1024;

/**
 * Default bounded head read: read at most `maxBytes` from the start of a file.
 * Returns `null` when the file cannot be opened or read.
 *
 * @param {string} absPath
 * @param {number} maxBytes
 * @returns {string|null}
 */
export function defaultReadHeadWindow(absPath, maxBytes = STAMP_HEAD_WINDOW_BYTES) {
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