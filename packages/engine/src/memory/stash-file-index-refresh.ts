import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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
  params: StashFileIndexRefreshParams,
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
