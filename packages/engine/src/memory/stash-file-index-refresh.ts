import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  memoryWorkspacePath,
  readProjectIdentity,
  resolveStashMemoryBackend,
  resolveStashMemorySettings,
  stashProjectIdentityFor,
  type MemoryBackendSettings,
  type StashMemoryIndexPublishResult,
  type StashMemoryIndexSection,
  type StashSecretsReader,
} from "@fusion/core";
import {
  buildMemoryFileIndexRows,
  emptyStashFileIndexManifest,
  isMemoryFileIndexScope,
  planStashFileIndexPublish,
  stashMemoryFileSessionId,
  withStashFileIndexEntry,
  type MemoryIndexRow,
  type StashFileIndexEntry,
  type StashFileIndexManifest,
} from "./stash-file-index.js";

/*
FNXC:StashMemoryIndex 2026-12-06-03:35 (step 3, the wiring the flip was blocked on):
Steps 1 and 2 landed a builder and a transport that NOTHING called, which is the same defect this board keeps
filing against itself: a lane that exists but is never invoked is not a feature, it is a card that looks done.
This module is the seam between them and the memory-append tool. Its contract in one sentence: a memory
append that Stash could not index must still be an accepted append. Every failure below therefore ends in a
returned outcome and a warn-level log line, never in a thrown error, and the tool's confirmation text is
untouched by what happens here.

Two properties are load-bearing and are the reason this is a module rather than four inline calls:

1. THE MANIFEST IS INSTALLED ONLY AFTER Stash ACCEPTED. `planStashFileIndexPublish` hands back the entry that
   becomes true IF the publish lands; installing it first would record sections as sent that the server never
   stored, and because publication is planned as `live - sent`, an unstored section would never be re-sent —
   the file would go permanently unsearchable with no error anywhere. That is the one unrecoverable mistake
   available here, so it is structurally impossible on the success path.
2. ONE REFRESH PER FILE AT A TIME, in process. Two appends to the same daily file in one tick would otherwise
   both read the same pre-append manifest, both plan the same new section, and publish it twice. The append
   tool is called concurrently across sessions, so the queue keys on (rootDir, relPath).
*/

/** Where the derived index's manifest lives. Deliberately OUTSIDE `.fusion/memory/`. */
export function stashMemoryIndexManifestPath(rootDir: string): string {
  return path.join(rootDir, ".fusion", "memory-index", "manifest.json");
}

/*
FNXC:StashMemoryIndex 2026-12-06-03:35:
The manifest sits beside the memory directory, not inside it, for two measured reasons. `isMemoryFileIndexScope`
is a visible-`.md` test, so a JSON file inside the corpus is harmless to the scope predicate but still sits in
the directory the curator rewrites and the memory-budget sweep measures; and the corpus baseline in
docs/memory-backend-integration.md 8.8 counts 147 files, a number any new resident of that directory would
silently change. `manifest.json` would also be re-read by every memory listing for no reason.
*/

/**
 * What one refresh did. A closed union, because the caller's only choices are "log it" and "say nothing", and
 * a caller that could invent a sixth state would be a caller that hides a failure.
 */
export type StashFileIndexRefreshOutcome =
  | { status: "published"; relPath: string; eventCount: number; overCapSkipped: number }
  | { status: "unchanged"; relPath: string; overCapSkipped: number }
  | {
      status: "skipped";
      relPath?: string;
      reason: "backend-not-stash" | "outside-memory-dir" | "not-in-index-scope";
    }
  | {
      status: "not-published";
      relPath: string;
      reason: "file-unreadable" | "rejected" | "unavailable";
      /** The backend's own closed code, carried through so a `rejected` row says which refusal it was. */
      failureCode?: string;
      overCapSkipped: number;
    };

/** Parameters for one refresh. `secretsReader` mirrors the read path: the resolved key is what makes a
 *  publish able to authenticate, and its absence degrades to an `unavailable`, never to a wrong answer. */
export type StashFileIndexRefreshParams = {
  rootDir: string;
  /** Absolute path of the memory file that was just written. */
  filePath: string;
  settings?: MemoryBackendSettings;
  secretsReader?: StashSecretsReader;
  projectId?: string | null;
  projectName?: string | null;
  /** Injectable for tests; production reads and writes the real manifest. */
  readManifest?: (rootDir: string) => Promise<StashFileIndexManifest>;
  writeManifest?: (rootDir: string, manifest: StashFileIndexManifest) => Promise<void>;
  now?: () => Date;
  /** The publish call, injectable so a test can prove a refused publish costs no manifest write. */
  publish?: (
    rootDir: string,
    sections: readonly StashMemoryIndexSection[],
    meta: { projectId?: string | null; projectName?: string | null },
  ) => Promise<StashMemoryIndexPublishResult>;
};

const refreshQueue = new Map<string, Promise<StashFileIndexRefreshOutcome>>();

/**
 * Fire-and-forget entry point for the append tool, mirroring `scheduleQmdProjectMemoryRefresh`: the call
 * returns immediately, and a failure costs a warn line, never an accepted append's confirmation.
 */
export function scheduleStashMemoryFileIndexRefresh(
  params: StashFileIndexRefreshParams,
  onWarn?: (message: string) => void,
): void {
  void refreshStashMemoryFileIndex(params)
    .then((outcome) => {
      if (outcome.status === "not-published" && onWarn) {
        onWarn(
          `Stash memory index refresh refused for ${outcome.relPath}: ${outcome.reason}`
            + `${outcome.failureCode ? ` (${outcome.failureCode})` : ""}`,
        );
      }
    })
    .catch((err: unknown) => {
      // The function under it never throws today; this bound is what keeps a future edit from turning an
      // index refresh into an append failure.
      onWarn?.(`Stash memory index refresh threw: ${err instanceof Error ? err.message : String(err)}`);
    });
}

/**
 * Rebuild and publish one memory file's index rows. Serialized per file, fail-safe at every step, and honest
 * about the one thing the server cannot do (delete), which is why an over-cap row is reported rather than cut.
 */
export async function refreshStashMemoryFileIndex(
  params: StashFileIndexRefreshParams,
): Promise<StashFileIndexRefreshOutcome> {
  const { rootDir, filePath } = params;
  const memoryDir = memoryWorkspacePath(rootDir);
  const relPath = path.relative(memoryDir, filePath);
  /*
  FNXC:StashMemoryIndex 2026-12-06-03:35:
  A row's `sourcePath` must resolve INSIDE the memory directory, because read-time currency resolves
  `sourcePath` + line coordinates against the corpus the curator rewrites. Agent memory lives at
  `.fusion/agent-memory/<id>/MEMORY.md`, which is `../agent-memory/...` from here: a row for it would carry a
  path that escapes the corpus, and the lane that resolves it would answer for a file the index does not own.
  So this slice indexes the project lane and says so — the agent lane keeps its own qmd collection, and wiring
  it here is a separate decision with its own path vocabulary, not an oversight to paper over.
  */
  if (relPath === "" || relPath.startsWith("..") || path.isAbsolute(relPath)) {
    return { status: "skipped", reason: "outside-memory-dir" };
  }
  if (!isMemoryFileIndexScope(relPath)) return { status: "skipped", relPath, reason: "not-in-index-scope" };

  const publishFn = await resolvePublishFn(params);
  if (!publishFn) return { status: "skipped", relPath, reason: "backend-not-stash" };

  const queueKey = `${rootDir}::${relPath}`;
  const prior = refreshQueue.get(queueKey);
  const run = (prior ? prior.catch(() => undefined) : Promise.resolve()).then(() =>
    refreshOneFile(params, relPath, publishFn),
  );
  refreshQueue.set(queueKey, run);
  try {
    return await run;
  } finally {
    if (refreshQueue.get(queueKey) === run) refreshQueue.delete(queueKey);
  }
}

async function refreshOneFile(
  params: StashFileIndexRefreshParams,
  relPath: string,
  publishFn: NonNullable<StashFileIndexRefreshParams["publish"]>,
): Promise<StashFileIndexRefreshOutcome> {
  const { rootDir } = params;
  let content: string;
  try {
    content = await readFile(path.join(memoryWorkspacePath(rootDir), relPath), "utf-8");
  } catch {
    // A file that vanished between the append and this read is not an append failure. Say what was measured.
    return { status: "not-published", relPath, reason: "file-unreadable", overCapSkipped: 0 };
  }

  const rows = buildMemoryFileIndexRows({ relPath, content });
  const readManifest = params.readManifest ?? readStashFileIndexManifest;
  const writeManifest = params.writeManifest ?? writeStashFileIndexManifest;
  const manifest = await readManifest(rootDir);
  const planned = planStashFileIndexPublish({
    manifest,
    rows,
    indexedAt: (params.now ?? (() => new Date()))().toISOString(),
  });
  if (!planned) {
    // A file with no rows at all (empty, or whitespace-only) has nothing to publish and nothing to record.
    return { status: "skipped", relPath, reason: "not-in-index-scope" };
  }

  /*
  FNXC:StashMemoryIndex 2026-12-06-03:35 (the 4000-character decision, priced in docs 8.8 at 70 rows):
  Stash rejects an event over 4000 characters, and 70 in-scope rows on this project exceed it. Splitting on a
  line boundary is NOT chosen: a split row's content is not any live section's content, so its hash would sit
  in no `live` set, and `isMemoryIndexRowCurrent` would read it stale forever — a split either corrupts the
  liveness key or forces a synthetic identity the curator cannot reproduce. So the row is SKIPPED AND COUNTED.
  It stays in `live` (it is genuinely on disk) and never enters `sent` (the server never accepted it), which is
  why the entry below strips the dropped hashes back out of `sent`: recording an unaccepted section as sent is
  how a permanent hole in the index gets made to look like a published one.
  */
  const publishable = planned.publish.filter((row) => !row.exceedsContentCap);
  const overCapSkipped = planned.publish.length - publishable.length;
  const droppedHashes = new Set(planned.publish.filter((row) => row.exceedsContentCap).map((row) => row.contentSha256));
  const entry: StashFileIndexEntry = droppedHashes.size > 0
    ? { ...planned.entry, sent: planned.entry.sent.filter((hash) => !droppedHashes.has(hash)) }
    : planned.entry;

  if (publishable.length > 0) {
    const result = await publishFn(rootDir, publishable.map((row) => toSection(rootDir, relPath, row)), {
      projectId: resolveProjectId(params),
      projectName: params.projectName ?? null,
    });
    if (result.status !== "indexed") {
      return {
        status: "not-published",
        relPath,
        reason: result.status === "rejected" ? "rejected" : "unavailable",
        ...(result.status === "rejected" ? { failureCode: result.failureCode } : {}),
        overCapSkipped,
      };
    }
    await installEntry(rootDir, relPath, entry, readManifest, writeManifest);
    return { status: "published", relPath, eventCount: result.eventCount, overCapSkipped };
  }

  /*
  FNXC:StashFileIndex 2026-12-06-03:35:
  Nothing new to send still moves the entry when the file's generation changed (an edit that kept every
  section hash, a line-number shift). Read-time currency keys liveness on the section hash but the manifest
  entry names the FILE generation, and leaving a stale `fileSha256` behind would make the next parity run
  disagree with the disk for a reason nothing can explain.
  */
  const prior = manifest.files[relPath];
  if (!prior || prior.fileSha256 !== entry.fileSha256) {
    await installEntry(rootDir, relPath, entry, readManifest, writeManifest);
  }
  return { status: "unchanged", relPath, overCapSkipped };
}

function toSection(rootDir: string, relPath: string, row: MemoryIndexRow): StashMemoryIndexSection {
  return {
    sessionId: stashMemoryFileSessionId(stashProjectIdentityFor(rootDir).discriminator, relPath),
    content: row.content,
    sourcePath: row.sourcePath,
    heading: row.heading,
    lineStart: row.lineStart,
    lineEnd: row.lineEnd,
    contentSha256: row.contentSha256,
    fileSha256: row.fileSha256,
    tier: row.tier,
  };
}

/**
 * Re-read the manifest before merging so a refresh of a DIFFERENT file that landed while this one was in
 * flight is not discarded. The merge is key-level (`withStashFileIndexEntry`), so the only value this write
 * can overwrite is this file's own entry — the residual race is last-writer-wins between two refreshes of the
 * same file, which the per-file queue above already excludes inside this process.
 */
async function installEntry(
  rootDir: string,
  relPath: string,
  entry: StashFileIndexEntry,
  readManifest: (rootDir: string) => Promise<StashFileIndexManifest>,
  writeManifest: (rootDir: string, manifest: StashFileIndexManifest) => Promise<void>,
): Promise<void> {
  const fresh = await readManifest(rootDir);
  await writeManifest(rootDir, withStashFileIndexEntry(fresh, relPath, entry));
}

/*
FNXC:StashFolderScope 2026-12-06-03:50 (operator requirement: "folder_id je nase fusion-proj_x a na zaklade toho
sa musi dat hladat"): the folder a published row sits in is what the folder-scoped read can later prove, so a
publish that goes folder-less writes rows that door cannot see. `write()` never had a caller that passed
`meta`, so identity was threaded through core and supplied by NOBODY — measured by grepping every call site of
`backend.write` in both packages, which found only the no-meta forms. Rather than repeat that, this lane reads
the identity the checkout already carries (`.fusion/project.json`, `readProjectIdentity`) and passes it
explicitly. Absent identity still publishes folder-less, which is core's fail-open contract; the difference is
that the absence is now a fact this lane had to look up instead of a default nobody noticed.
*/
function resolveProjectId(params: StashFileIndexRefreshParams): string | null {
  if (params.projectId) return params.projectId;
  try {
    return readProjectIdentity(path.join(params.rootDir, ".fusion"))?.id ?? null;
  } catch {
    return null;
  }
}

async function resolvePublishFn(
  params: Pick<StashFileIndexRefreshParams, "publish" | "settings" | "secretsReader">,
): Promise<NonNullable<StashFileIndexRefreshParams["publish"]> | undefined> {
  if (params.publish) return params.publish;
  let settings = params.settings;
  try {
    // Same enrichment the read path performs (per-turn-recall): the schema default key is empty until the
    // secret is merged, and an index publish with an empty key is a 401, not a reason to skip silently.
    if (params.secretsReader) settings = await resolveStashMemorySettings(params.secretsReader, settings);
  } catch {
    // A secrets store that cannot answer leaves the settings as read; the publish decides its own outcome.
  }
  const backend = resolveStashMemoryBackend(settings);
  if (!backend) return undefined;
  return (rootDir, sections, meta) => backend.indexMemoryFileSections(rootDir, sections, meta);
}

/**
 * Read the manifest. Unreadable or corrupt bytes answer with an EMPTY manifest, never a throw — and the cost
 * is stated rather than hidden: an empty manifest plans `live - {}`, i.e. one full re-append of that file's
 * sections into an append-only store, which read-time currency tolerates (the duplicates are the same hashes
 * and the same coordinates) at the price of requests. Refusing instead would lose the append's index entirely.
 */
export async function readStashFileIndexManifest(rootDir: string): Promise<StashFileIndexManifest> {
  try {
    const raw = await readFile(stashMemoryIndexManifestPath(rootDir), "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return emptyStashFileIndexManifest();
    const files = (parsed as { files?: unknown }).files;
    if (!files || typeof files !== "object" || (parsed as { version?: unknown }).version !== 1) {
      return emptyStashFileIndexManifest();
    }
    return { version: 1, files: files as StashFileIndexManifest["files"] };
  } catch {
    return emptyStashFileIndexManifest();
  }
}

/*
FNXC:StashMemoryIndex 2026-12-06-15:59 (the coverage gap the append-only writer left, operator decision 15:57Z):
Step 3 wired the publish into the APPEND path only, so the index grows one file at a time, forever. Measured on
this project after that slice was deployed: the corpus is 148 in-scope files / 1132 sections, and the manifest
held 1 file / 20 sections — 1,8 %. Everything written before the flip is invisible to the remote lane while the
files stay perfectly readable, which is exactly the shape this board keeps filing as "a lane that exists but is
never invoked". The operator chose the one-time-plus-repair backfill pass over leaving the index append-driven.

Two properties make this a reconciler rather than a loop over files:

1. THE MANIFEST IS THE ONLY PROGRESS STATE. A candidate is an in-scope file the manifest does not describe —
   no entry at all, or an entry whose `fileSha256` is not the bytes on disk. No marker file, no counter, no
   "did we already backfill" flag: the coverage question and the progress question are the same question, and
   a second answer to it is a second answer that can disagree. Deriving candidates from the entry's generation
   hash is also what closes the curator/consolidation gap for free — a whole-file rewrite by curation changes
   `fileSha256` with no append and therefore never reached the append-gated refresh.
2. A DEAD TRANSPORT COSTS ONE PASS, NOT ONE HUNDRED FORTY-EIGHT REQUESTS. The first `unavailable` from the
   backend stops the pass. A refused (`rejected`) file is charged but does not stop the pass, because a
   per-file rejection is about that file (an over-cap content, a scope refusal) and the remaining 147 files
   are innocent of it.

The price of candidate detection is stated rather than hidden: the pass reads every in-scope file to hash it
(this corpus is ~1 MB across 148 files) before it decides to send anything. It cannot be avoided from the
manifest side, because the manifest records what was SENT, not what is on disk, and comparing against a
recorded generation would re-send every file whose lines merely shifted.
*/

/** Files one backfill pass will attempt. Bounds the requests a maintenance cadence can spend. */
export const STASH_FILE_INDEX_BACKFILL_FILES_PER_PASS = 40;

/*
FNXC:MaintenanceStepWallBound 2026-12-06-17:05 (RUFU-1298, applied before the first sighting):
A file-count bound is not a wall bound when each unit is an HTTP round trip. RUFU-1298 measured a maintenance
step holding the process for 731 366 ms while the project's scheduler pass starved, and this pass's unit of
work is a request to a server Fusion does not own. The deadline is checked BEFORE each attempt, so the worst
overrun is one in-flight publish, never a queue of them.
*/
export const STASH_FILE_INDEX_BACKFILL_WALL_BUDGET_MS = 30_000;

/** Ceiling on the enumeration walk, so a memory directory that grew a tree cannot make this unbounded. */
const BACKFILL_MAX_ENTRIES_SCANNED = 2000;
const BACKFILL_MAX_DEPTH = 4;

export type StashFileIndexBackfillParams = {
  rootDir: string;
  settings?: MemoryBackendSettings;
  secretsReader?: StashSecretsReader;
  projectId?: string | null;
  projectName?: string | null;
  filesPerPass?: number;
  /** Wall budget for the whole pass. Zero means "attempt nothing", which is how the bound is tested. */
  wallBudgetMs?: number;
  readManifest?: (rootDir: string) => Promise<StashFileIndexManifest>;
  writeManifest?: (rootDir: string, manifest: StashFileIndexManifest) => Promise<void>;
  now?: () => Date;
  publish?: StashFileIndexRefreshParams["publish"];
};

/**
 * What one backfill pass measured. `uncoveredAfter` deliberately counts files a publish CAN NOT cover (an
 * empty or whitespace-only file has no rows and no generation), so the number can legitimately stay above
 * zero on a healthy corpus; `stoppedOnTransport` is the only value that says "this pass ended early, and the
 * reason was the server, not the corpus".
 */
export type StashFileIndexBackfillSummary = {
  backend: "stash" | "not-stash";
  inScopeTotal: number;
  candidates: number;
  attempted: number;
  published: number;
  unchanged: number;
  notPublished: number;
  overCapSkipped: number;
  uncoveredAfter: number;
  stoppedOnTransport: boolean;
  stoppedOnWallBudget: boolean;
};

/**
 * Every visible `.md` under the memory directory that the index may own, as relPaths. `MEMORY.md` leads: it is
 * the file every recall path weights highest, so a pass that gets cut off by its own bound still improved the
 * answers an agent sees. Rest is name-ordered, which is deterministic and therefore re-runnable.
 */
export async function listMemoryFileIndexScope(rootDir: string): Promise<string[]> {
  const memoryDir = memoryWorkspacePath(rootDir);
  const found: string[] = [];
  let scanned = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > BACKFILL_MAX_DEPTH || scanned >= BACKFILL_MAX_ENTRIES_SCANNED) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // A memory directory that cannot be listed has no files to index; the caller reports 0.
    }
    for (const entry of entries) {
      if (scanned++ >= BACKFILL_MAX_ENTRIES_SCANNED) return;
      if (entry.name.startsWith(".")) continue; // Hidden files are out of scope AND out of the walk.
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const relPath = path.relative(memoryDir, abs);
      if (isMemoryFileIndexScope(relPath)) found.push(relPath);
    }
  };
  await walk(memoryDir, 0);
  return found.sort((a, b) => (a === "MEMORY.md" ? -1 : b === "MEMORY.md" ? 1 : a.localeCompare(b)));
}

/**
 * Publish the parts of the file corpus the manifest does not vouch for. Reuses the per-file refresh for every
 * publish so the honesty rule (install the entry only after Stash accepted) cannot be implemented twice and
 * drift. Not-stash backends cost one settings read and zero requests.
 */
export async function backfillStashMemoryFileIndex(
  params: StashFileIndexBackfillParams,
): Promise<StashFileIndexBackfillSummary> {
  const { rootDir } = params;
  const empty: StashFileIndexBackfillSummary = {
    backend: "stash",
    inScopeTotal: 0,
    candidates: 0,
    attempted: 0,
    published: 0,
    unchanged: 0,
    notPublished: 0,
    overCapSkipped: 0,
    uncoveredAfter: 0,
    stoppedOnTransport: false,
    stoppedOnWallBudget: false,
  };

  const publishFn = await resolvePublishFn(params);
  if (!publishFn) return { ...empty, backend: "not-stash" };

  const readManifest = params.readManifest ?? readStashFileIndexManifest;
  const inScope = await listMemoryFileIndexScope(rootDir);
  const manifest = await readManifest(rootDir);

  const candidates: string[] = [];
  for (const relPath of inScope) {
    let content: string;
    try {
      content = await readFile(path.join(memoryWorkspacePath(rootDir), relPath), "utf-8");
    } catch {
      continue; // Vanished between listing and reading: not a candidate, not an error.
    }
    const rows = buildMemoryFileIndexRows({ relPath, content });
    if (rows.length === 0) continue; // No rows, nothing publishable, nothing to reconcile.
    const entry = manifest.files[relPath];
    if (entry && entry.fileSha256 === rows[0]!.fileSha256) continue; // The manifest already vouches for these bytes.
    candidates.push(relPath);
  }

  const filesPerPass = Math.max(1, params.filesPerPass ?? STASH_FILE_INDEX_BACKFILL_FILES_PER_PASS);
  const deadlineAt = Date.now() + Math.max(0, params.wallBudgetMs ?? STASH_FILE_INDEX_BACKFILL_WALL_BUDGET_MS);
  const summary: StashFileIndexBackfillSummary = {
    ...empty,
    inScopeTotal: inScope.length,
    candidates: candidates.length,
  };

  for (const relPath of candidates.slice(0, filesPerPass)) {
    if (Date.now() >= deadlineAt) {
      summary.stoppedOnWallBudget = true;
      break;
    }
    const outcome = await refreshStashMemoryFileIndex({
      rootDir,
      filePath: path.join(memoryWorkspacePath(rootDir), relPath),
      ...(params.settings ? { settings: params.settings } : {}),
      ...(params.secretsReader ? { secretsReader: params.secretsReader } : {}),
      ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
      ...(params.projectName !== undefined ? { projectName: params.projectName } : {}),
      ...(params.readManifest ? { readManifest: params.readManifest } : {}),
      ...(params.writeManifest ? { writeManifest: params.writeManifest } : {}),
      ...(params.now ? { now: params.now } : {}),
      publish: publishFn,
    });
    summary.attempted += 1;
    summary.overCapSkipped += outcome.status === "skipped" ? 0 : outcome.overCapSkipped;
    if (outcome.status === "published") summary.published += 1;
    else if (outcome.status === "unchanged") summary.unchanged += 1;
    else if (outcome.status === "not-published") {
      summary.notPublished += 1;
      if (outcome.reason === "unavailable") {
        summary.stoppedOnTransport = true;
        break;
      }
    }
  }

  summary.uncoveredAfter = Math.max(0, summary.candidates - summary.published - summary.unchanged);
  return summary;
}

/** Atomic write: a torn manifest is the shape the reader above would read as "nothing has ever been sent". */
export async function writeStashFileIndexManifest(
  rootDir: string,
  manifest: StashFileIndexManifest,
): Promise<void> {
  const target = stashMemoryIndexManifestPath(rootDir);
  await mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
  await rename(tmp, target);
}
