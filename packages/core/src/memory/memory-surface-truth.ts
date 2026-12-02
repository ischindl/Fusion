/*
FNXC:MemorySurfaceTruth 2026-11-18-02:05:
Two memory surfaces reported a result from a backend the operator never configured, and both were
indistinguishable from success. Measured 2026-11-18 on a project with `memoryBackendType: "stash"`:

1. `POST /api/memory/test` overrode the settings object with `{ memoryBackendType: "qmd" }` before
   searching, so with Stash configured it probed qmd and reported the LAST Stash read outcome as if
   it were this test's result. The operator's "test" button could therefore answer `ok` while the
   configured server was unreachable, and it did — the same afternoon's audit carried
   `memory:stash-read-refused` (`code: unreachable`, `keyResolved: true`) beside a test surface that
   never asked the configured backend anything.
2. `PUT /api/memory/file` gates on the configured backend's `capabilities.writable` (Stash answers
   `writable: true`) and then calls `writeProjectMemoryFile`, which writes the local workspace and
   returns `backend: "file"`. `MemoryBackend` has no path-scoped write (`read`/`write`/`exists`/
   `get`/`search` only), so routing that save through `writeMemory()` is NOT a fix — it would put a
   per-file body into the long-term memory blob and discard the path. The honest deliverable is
   therefore disclosure: the response names where the bytes landed and says when that is not where
   the memory screen reads from.

Both decisions are pure functions here so they are testable without a server boot, and so the route
layer cannot re-derive them differently.
*/

import {
  DEFAULT_MEMORY_BACKEND,
  MEMORY_BACKEND_SETTINGS_KEYS,
} from "./memory-backend.js";

/*
FNXC:MemorySurfaceTruth 2026-11-18-02:05:
These modules mirror `resolveMemoryBackend` rather than restating it: the absent setting resolves to
`DEFAULT_MEMORY_BACKEND` ("qmd"), NOT "file". A locally invented "file" default would have made
`describeMemoryFileWrite` claim no divergence for exactly the projects whose screen reads qmd.
`MemorySettings` is not exported from `memory-backend.ts`, so the shape is declared structurally
here and stays assignment-compatible with it.
*/

/** Structural mirror of the settings shape `resolveMemoryBackend` accepts. */
export interface MemoryBackendSettingsInput {
  memoryEnabled?: boolean;
  memoryBackendType?: string;
  [key: string]: unknown;
}

function configuredBackendType(settings?: MemoryBackendSettingsInput): string {
  const raw = settings?.[MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE] as string | undefined;
  return raw || DEFAULT_MEMORY_BACKEND;
}

/** What a memory probe actually exercised, and what the operator must know about it. */
export interface MemoryTestTarget {
  /** Backend the search ran against. `qmd` only when qmd is the configured backend. */
  testedBackend: string;
  /** True only when qmd is configured but not installed, so the probe fell back to files. */
  usedFallback: boolean;
  /** Operator-visible truth about the gap, or null when the probe tested what was configured. */
  notice: string | null;
}

/**
 * Decide which backend a memory test must exercise. The configured backend always wins; the qmd
 * fallback exists solely because a qmd-configured project with no qmd binary still deserves an
 * answer from the local files. A configured `stash` never silently becomes a qmd test.
 */
export function resolveMemoryTestTarget(
  settings?: MemoryBackendSettingsInput,
  qmdAvailable = false,
): MemoryTestTarget {
  const configured = configuredBackendType(settings);
  if (configured === "qmd" && !qmdAvailable) {
    return {
      testedBackend: "file",
      usedFallback: true,
      notice:
        "qmd is configured but not installed, so this test read the local memory files. Install qmd to test the configured backend.",
    };
  }
  return { testedBackend: configured, usedFallback: false, notice: null };
}

/** Settings object that makes `searchProjectMemory` hit `target`, without mutating the caller's. */
export function settingsForMemoryTestTarget(
  settings: MemoryBackendSettingsInput | undefined,
  target: MemoryTestTarget,
): MemoryBackendSettingsInput | undefined {
  if (target.testedBackend === configuredBackendType(settings)) return settings;
  return {
    ...(settings ?? {}),
    [MEMORY_BACKEND_SETTINGS_KEYS.MEMORY_BACKEND_TYPE]: target.testedBackend,
  };
}

/** Where a per-file memory save landed, relative to what the memory screen reads. */
export interface MemoryFileWriteTruth {
  /** Always `file`: the per-file editor writes the local memory workspace. */
  storedIn: "file";
  /** Backend the memory screen reads from, which may not be `file`. */
  configuredBackend: string;
  /** True when the configured backend never received the bytes, i.e. the file will not appear there. */
  diverges: boolean;
  /** Operator-visible sentence explaining the divergence, or null when there is none. */
  notice: string | null;
}

/**
 * Describe what a per-file write did. Callers must not pretend the configured backend accepted it:
 * the writable-capability gate that passes for Stash does not mean Stash received the bytes.
 *
 * `indexRefreshed` is true when the caller reconciled the workspace write into the configured
 * backend afterwards — today that is only the qmd path (`scheduleQmdProjectMemoryRefresh`). A qmd
 * project therefore does NOT diverge; a Stash project does, because nothing carries the file there.
 */
export function describeMemoryFileWrite(
  settings?: MemoryBackendSettingsInput,
  opts: { indexRefreshed?: boolean } = {},
): MemoryFileWriteTruth {
  const configured = configuredBackendType(settings);
  const diverges = configured !== "file" && opts.indexRefreshed !== true;
  return {
    storedIn: "file",
    configuredBackend: configured,
    diverges,
    notice: diverges
      ? `This file was saved to the local memory workspace, not to the "${configured}" backend your memory screen reads from, so it will not appear there.`
      : null,
  };
}

/*
FNXC:MemoryIndexTruth 2026-11-24-21:16 (RUFU-927):
Project-scope memory retrieval went silently blind on any workspace the operator moved or renamed.
The qmd collection identity is `fusion-memory-<slug>-<sha1(absRoot)[:12]>` (`qmdMemoryCollectionName`),
so the expected name for a live root simply never existed after a move, and every layer below that
point swallowed the consequence: `ensureQmdProjectMemoryCollection` accepted ANY message matching
`/already exists|exists/i` as a successful registration without ever asking WHICH directory the
registered collection indexes, and `searchWithQmd` ended in a bare `catch { return [] }`.

Measured 2026-11-24 on this host, with `qmd 2.9.0` installed at `/usr/bin/qmd` (the
"qmd is not installed" hypothesis is falsified by the binary itself):
- `qmd collection show fusion-memory-fusion-80a31f060f1e` answers `Path: /home/schindler/fusion/.fusion/memory`
  - a root that no longer exists - while the live roots are `/home/schindler/git/Fusion` (whose own
  collection `fusion-memory-fusion-c5a69b9f0d5c` exists and answers) and this task worktree.
- `qmd collection show <absent>` exits 1 printing `Collection not found: <name>`; `qmd search
  --collection <absent>` prints that SAME sentence on stdout with exit 0, so `JSON.parse` throws and
  the bare catch turns a refusal into an empty page.
- `qmd collection add <path> --name <taken>` prints `Collection '<name>' already exists.` and KEEPS
  the old binding (exit 1 for a different path, exit 0 for the same path). The old loose matcher read
  both as success, so a drifted index stayed drifted forever while the engine believed it had registered.

Consequence that made this a correctness bug and not a diagnostic nicety: with the project lane dead,
`QmdMemoryBackend.search` fell through to `searchMemoryFiles(...)` which stamps its rows
`backend: "qmd"`, and the `fn_memory_search` empty answer asserted "every word token was searched".
An agent could not tell "this project has no rules" from "the rule book is unreachable", and the
downstream card SANE-585 - whose acceptance criterion read `fn_memory_search finds the durable rules`
- was structurally unsatisfiable for the whole second half of its run. The invariant installed here:
A REFUSAL MAY NEVER BE REPORTED AS AN EMPTY RESULT SET, AND AN ANSWER MAY NEVER VOUCH FOR A LANE THAT
DID NOT ANSWER.

Every decision below is pure and I/O-free for the same reason the two above are: the route layer, the
qmd lane, and the agent tool must not each re-derive the verdict differently, and a decision that
inspected the filesystem could not be tested without a live index.
*/

/** The closed verdict for whether the registered project index actually covers this workspace. */
export const QMD_INDEX_VERDICTS = ["bound", "drifted", "absent", "unknown"] as const;
export type QmdIndexVerdict = (typeof QMD_INDEX_VERDICTS)[number];

/**
 * The closed classification of a qmd call that did not answer. `protocol-error` is the honest residue:
 * an answer this build cannot parse is NOT evidence that the index is empty. A missing binary is its
 * own code because its remedy (install qmd) is not the remedy for a missing collection.
 */
export const QMD_SEARCH_FAILURE_CODES = [
  "collection-not-found",
  "binary-missing",
  "timeout",
  "protocol-error",
] as const;
export type QmdSearchFailureCode = (typeof QMD_SEARCH_FAILURE_CODES)[number];

/**
 * The project-lane axis of a memory answer. It is ORTHOGONAL to `MemorySearchEmptyReason` (engine) and
 * deliberately carries no empty-result code: an answer may return rows AND have a dead index, which is
 * exactly the reported failure shape (agent-memory rows filled the whole limit while the project index
 * refused). `answered` is only ever set by a lane that actually ran and returned. `collection-drifted`
 * lives here because the drift is a fact about the lane, not about whether rows came back: a drifted
 * index happily answers - about the workspace that used to live at that path.
 */
export const MEMORY_PROJECT_LANE_CODES = [
  "answered",
  ...QMD_SEARCH_FAILURE_CODES,
  "collection-drifted",
  "remote-refused",
  "index-unverified",
] as const;
export type MemoryProjectLaneCode = (typeof MEMORY_PROJECT_LANE_CODES)[number];

/** What a verdict is about: which index, which directory it should have covered, what it said. */
export interface QmdIndexVerdictContext {
  /** Expected collection name the verdict is about, when the verdict concerns the qmd index. */
  collectionName?: string;
  /** The live memory directory the collection was expected to index. */
  memoryDir?: string;
  /** What `qmd collection show` reported as the indexed directory, for a drifted verdict. */
  reportedPath?: string | null;
  /** Single-line, capped, sanitized cause. Never a secret, a connection string, or a response body. */
  detail?: string;
}

/** One project lane's verdict, carried out of core through the `onProjectLaneDegradation` out-param. */
export interface MemoryProjectLaneVerdict extends QmdIndexVerdictContext {
  status: "answered" | "degraded";
  code: MemoryProjectLaneCode;
  /** The binding verdict that explains the code, when a binding probe produced one. */
  indexVerdict?: QmdIndexVerdict;
  /**
   * How many rows in the SAME answer came from the deterministic file scan while carrying the qmd backend
   * label. `QmdMemoryBackend.search` falls back to `searchMemoryFiles(..., "qmd")`, and those rows are
   * otherwise indistinguishable from indexed hits - which is how a dead index passed for a project with
   * nothing worth remembering.
   */
  fallbackRowCount?: number;
}

/** An `execFile`-shaped failure: message plus whatever stdout/stderr the child produced. */
type QmdFailurePayload = {
  message?: string;
  stdout?: string;
  stderr?: string;
  code?: string | number | null;
  signal?: string | null;
};

/** Longest retained raw cause string. Anything longer was a response body, not a diagnostic. */
const MEMORY_TRUTH_DETAIL_MAX = 180;

/** Longest retained rendered sentence. A verdict sentence names two absolute paths, so it needs room the
 *  raw-cause bound does not; it stays bounded so no verdict can stream an unbounded string into an answer. */
const MEMORY_TRUTH_SENTENCE_MAX = 600;

/**
 * Collapse a raw failure string into one capped, credential-free line. Codes-only discipline (RUFU-994's
 * `stashReadOutcome`) is what lets this travel to an agent answer and an operator status payload at all;
 * the raw text stays in the engine log. Callers that render a sentence pass a wider `maxChars`: the cap
 * exists to reject response bodies, not to amputate the two directory paths that ARE the diagnosis.
 */
export function sanitizeMemoryTruthDetail(
  raw: string | null | undefined,
  maxChars: number = MEMORY_TRUTH_DETAIL_MAX,
): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  const oneLine = raw.replace(/[^\x20-\x7e]+/g, " ").trim();
  if (!oneLine) return undefined;
  const redacted = oneLine
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1[redacted]@")
    /*
     * ORDER IS THE SECURITY PROPERTY. The bearer rule must run BEFORE the key=value rule: a real header
     * reads `Authorization: Bearer <token>`, and the key rule's value class is one token (`[^\s,;]+`), so
     * run second it redacts only the word "Bearer" and hands the TOKEN itself straight through — measured
     * on this change: `authorization=bearer abc.def.ghi` came back as `authorization=[redacted] abc.def.ghi`
     * until the two lines were swapped. A sanitizer whose rule order leaks is worse than none, because it
     * makes the channel look safe; this channel is an agent-visible tool answer and an operator payload.
     */
    .replace(/\bbearer\s+[a-z0-9._~+/-]+=*/gi, "bearer [redacted]")
    .replace(/\b(authorization|proxy-authorization|cookie|set-cookie|api[-_]?key|access[-_]?token|password|secret)\b\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-[redacted]");
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars - 3)}...` : redacted;
}

/**
 * Extract the `Path:` line a `qmd collection show` answer carries (measured qmd 2.9.0 shape:
 * `  Path:     /abs/path/.fusion/memory`). Unrecognized output yields `undefined` - NEVER a match -
 * because an unreadable probe is a different state from a bound index, and collapsing the two is how a
 * drifted collection would get to report itself healthy.
 */
export function parseQmdCollectionPath(stdoutOrStderr: string | null | undefined): string | undefined {
  if (typeof stdoutOrStderr !== "string" || stdoutOrStderr.length === 0) return undefined;
  for (const line of stdoutOrStderr.split("\n")) {
    const match = /^\s*Path:\s*(\S.*?)\s*$/.exec(line);
    if (match?.[1]) return match[1].replace(/[\\]+/g, "/").replace(/\/+$/, "");
  }
  return undefined;
}

/** Compare two directory paths the way the qmd registry states them (posix separators, no trailing slash). */
function sameDirectoryPath(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const norm = (p: string) => p.replace(/[\\]+/g, "/").replace(/\/+$/, "");
  return norm(a) === norm(b);
}

/**
 * Decide whether the registered project index actually covers this workspace.
 *
 * `absent` is proven only by qmd naming the collection as not found; anything the parser could not read
 * is `unknown`. Never `bound` from unrecognized output (the Surface Enumeration state this closed set
 * exists to keep distinguishable).
 */
export function evaluateQmdCollectionBinding(input: {
  /** The live memory directory the collection must index: `memoryWorkspacePath(rootDir)`. */
  expectedPath: string;
  /** What `parseQmdCollectionPath` read back, or undefined when the answer carried no path. */
  reportedPath?: string | null;
  /** True when the probe answered `Collection not found` for this exact name. */
  collectionNotFound?: boolean;
}): QmdIndexVerdict {
  if (typeof input.reportedPath === "string" && input.reportedPath.length > 0) {
    return sameDirectoryPath(input.reportedPath, input.expectedPath) ? "bound" : "drifted";
  }
  if (input.collectionNotFound) return "absent";
  return "unknown";
}

/**
 * Classify a qmd failure into the closed code set. Reads ONLY structural fields of the thrown value and
 * never throws, so a hostile or absent payload still yields a verdict instead of a second failure.
 *
 * `collection-not-found` is checked first because qmd answers a missing collection on STDOUT with EXIT 0
 * (measured), so the text arrives through a JSON.parse SyntaxError rather than a rejected child.
 */
export function classifyQmdSearchFailure(err: unknown): QmdSearchFailureCode {
  const payload = (typeof err === "object" && err !== null ? err : { message: String(err ?? "") }) as QmdFailurePayload;
  const haystack = [payload.message, payload.stderr, payload.stdout]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n")
    .toLowerCase();
  const code = typeof payload.code === "string" ? payload.code.toLowerCase() : "";

  if (haystack.includes("collection not found")) return "collection-not-found";
  if (code === "enoent" || haystack.includes("enoent") || haystack.includes("command not found")) return "binary-missing";
  if (code === "etimedout" || haystack.includes("timed out") || haystack.includes("timeout") || payload.signal === "SIGTERM") {
    return "timeout";
  }
  return "protocol-error";
}

/**
 * The one precise answer to "did qmd say this collection was already registered?".
 *
 * The tolerance this replaces is the first half of the bug: `/already exists|exists/i` matched ANY
 * failure whose text merely contained "exists" - "no such index state exists", "collection database
 * does not exist" - and returned it as a successful registration, so the drift was never even noticed.
 * qmd's own wording (measured 2.9.0) is `Collection '<name>' already exists.`, which is what this
 * matches: the noun, then the phrase.
 */
export function isQmdCollectionAlreadyExistsMessage(text: string | null | undefined): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  return /\bcollection\b[^.\n]{0,80}\balready exists\b/i.test(text);
}

/** Does qmd's answer name this collection as not found? The only proof that produces `absent`. */
export function isQmdCollectionNotFoundMessage(text: string | null | undefined): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  return /\bcollection not found\b/i.test(text);
}

/*
 * One sentence per verdict, authored in ONE place so the agent answer, the operator payload, and any
 * future surface quote the same measurement. `bound` is included because the operator status route
 * names the healthy state too; a tool that only needs the failures filters on `status === "degraded"`.
 */
function indexVerdictSentence(verdict: QmdIndexVerdict, v: QmdIndexVerdictContext): string {
  const collection = v.collectionName ? `"${v.collectionName}"` : "the project memory index";
  const dir = v.memoryDir ?? "this workspace's project memory directory";
  switch (verdict) {
    case "bound":
      return `Project memory index ${collection} is bound to ${dir}.`;
    case "drifted":
      return `Project memory index ${collection} indexes ${v.reportedPath ?? "a different directory"} instead of ${dir}, so this workspace's project memory was never searched.`;
    case "absent":
      return `Project memory index ${collection} does not exist for ${dir}, so project-scope memory was not searched.`;
    case "unknown":
    default:
      return `Project memory index ${collection} answered in a shape this build cannot read, so it is unverified whether ${dir} is indexed.`;
  }
}

function failureSentence(code: MemoryProjectLaneCode, v: QmdIndexVerdictContext): string {
  const collection = v.collectionName ? `"${v.collectionName}"` : "the project memory index";
  switch (code) {
    case "collection-not-found":
      return `Project memory search refused: qmd reports no collection ${collection}. Project-scope results below, if any, came from the local memory file scan, not the index.`;
    case "collection-drifted":
      return `Project memory index ${collection} is registered against a directory other than this workspace's, so its answers describe another workspace.`;
    case "binary-missing":
      return "qmd is not installed, so the project memory index was never queried; only the local memory files were searched.";
    case "timeout":
      return `Project memory index ${collection} did not answer before its deadline (it timed out or overran its output bound), so its results are missing from this page.`;
    case "remote-refused":
      return "The project memory server refused this read, so project-scope results below, if any, came from the local memory files only.";
    case "index-unverified":
      return `Project memory index ${collection} was not queried by this build, so project-scope retrieval is unverified.`;
    case "protocol-error":
    default:
      return `Project memory index ${collection} failed in a way this build cannot classify, so its results may be missing.`;
  }
}

/**
 * Render EXACTLY ONE agent-readable sentence for a project-lane verdict. Never empty for a degraded
 * verdict, never two sentences, and single-line so one clause cannot reformat a tool answer.
 */
export function describeQmdIndexVerdict(
  verdict: QmdIndexVerdict,
  ctx: QmdIndexVerdictContext = {},
): string {
  return sanitizeMemoryTruthDetail(indexVerdictSentence(verdict, ctx), MEMORY_TRUTH_SENTENCE_MAX) ?? "";
}

/** The agent-facing sentence for a project-lane refusal, in the same single-sentence discipline. */
export function describeMemoryProjectLaneVerdict(v: MemoryProjectLaneVerdict): string {
  if (v.code === "answered") return "";
  /*
   * A binding verdict is the more specific fact whenever one exists: `collection-drifted` said through
   * the generic failure sentence would lose the two directory paths, and those paths ARE the diagnosis -
   * they are what tells an operator (or the next agent) that the workspace moved rather than that the
   * project forgot its rules.
   */
  const specific = v.indexVerdict && v.indexVerdict !== "bound" ? indexVerdictSentence(v.indexVerdict, v) : null;
  const disclosure =
    typeof v.fallbackRowCount === "number" && v.fallbackRowCount > 0
      ? ` The ${v.fallbackRowCount} project result(s) in this answer came from the local memory file scan, not the index.`
      : "";
  return (
    sanitizeMemoryTruthDetail(`${specific ?? failureSentence(v.code, v)}${disclosure}`, MEMORY_TRUTH_SENTENCE_MAX) ?? ""
  );
}
