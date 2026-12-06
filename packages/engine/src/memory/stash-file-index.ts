import { createHash } from "node:crypto";
import { isArchiveMemoryFileName } from "@fusion/core";
import { parseMemoryFile } from "./memory-budget.js";

/*
FNXC:StashFileIndex 2026-12-06-00:23 (operator invariant, `docs/memory-backend-integration.md` §8.2):
The operator approved the shape: files under `.fusion/memory/` remain the only writable store and Stash
becomes a derived, disposable index over exactly the directory qmd indexes today. This module is the pure
half of that index — the part that needs no server and therefore can be proven before any network call
exists.

Three rules are load-bearing here and each is why this file exists at all:

1. SECTION BOUNDARIES ARE THE CURATOR'S OWN. Rows are cut by `parseMemoryFile`, the same parser the
   long-term consolidation and roll-up use (`memory-budget.ts:181`, `long-term-consolidation.ts`), never by
   a second splitter invented beside it. If the two disagreed, every curator pass would look like a content
   change to the index and row counts would churn on files nobody edited — the exact drift the parity gate
   in §8.5 is supposed to catch. Reusing the parser is also what makes `line_start`/`line_end` honest: the
   parser's preamble + section line arrays concatenate back to the file's own line order.

2. IDENTITY IS PER FILE, AND TRUNCATION MAY NEVER EAT THE DISAMBIGUATOR. Today every memory event of a
   project shares one `session_id` (`memory-backend-stash.ts:1105`), so a stale row has no addressable
   container. One session per `(project, file)` is what makes a rebuild mean something. The label budget is
   64 characters (the cap the existing `stashSessionIdFor` slices to), and the readable part is what gets
   sacrificed, never the hash — a scheme that truncated the hash would collapse two long paths sharing a
   basename into one session and silently mix their rows.

3. READ-TIME CURRENCY, NOT DELETE. Stash exposes no route that deletes events by the free-form
   `session_id` label (`backend/services/memory_service.py` inserts into `history_events` with that string,
   and `DELETE FROM history_events WHERE … session_id = $2` exists only inside the transcript re-upload
   `replace` branch at `backend/routers/transcripts.py:140`). So "rebuild this file" cannot mean "delete the
   old rows" today. It means: stamp every row with the whole-file hash, keep the current hash per file in a
   local manifest, and filter at read time. A row whose file hash is not what the manifest names is stale and
   is dropped, which gives the disposable-index property (§8.2 edge 3) without a server capability Fusion
   does not have. When a real delete-by-label route lands, this manifest is what makes it safe to run: it
   names exactly which generations are dead.
*/

/** The cap Stash applies to one event body (`content.substring(0, 4000)`); exported so callers test it. */
export const STASH_EVENT_CONTENT_CHAR_CAP = 4000;

/** Label prefix for one memory FILE's session, distinct from the project-level `fusion-<disc>`. */
export const STASH_MEMORY_FILE_SESSION_PREFIX = "fusion-mem";

/** Upper bound on a `session_id` label, inherited from the existing `stashSessionIdFor` slice. */
export const STASH_SESSION_ID_MAX_LENGTH = 64;

/** Index tiers: cold rows stay searchable but must never be prompt-injected. */
export const MEMORY_INDEX_TIERS = ["hot", "cold"] as const;
export type MemoryIndexTier = (typeof MEMORY_INDEX_TIERS)[number];

/** One index row: one `## ` section of one memory file, with the coordinates to get back to it. */
export type MemoryIndexRow = {
  /** Path relative to the memory directory, e.g. `MEMORY.md` or `2026-12-05.md`. */
  readonly sourcePath: string;
  /** Heading text after `## `; the preamble row carries the empty string. */
  readonly heading: string;
  /** 1-based first line of the section in the file, heading line included. */
  readonly lineStart: number;
  /** 1-based last line of the section, inclusive. */
  readonly lineEnd: number;
  /** Exact section text (heading line + body lines), untruncated. */
  readonly content: string;
  /** sha256 of `content` — the row's own identity. */
  readonly contentSha256: string;
  /** sha256 of the whole file the row came from — the generation the manifest names. */
  readonly fileSha256: string;
  /** `cold` for retired `ARCHIVE-*` material: findable, never injected. */
  readonly tier: MemoryIndexTier;
  /**
   * True when `content` exceeds {@link STASH_EVENT_CONTENT_CHAR_CAP}. The row is NOT truncated: the silent
   * 4000-character cut is §8.1's finding 2, and a builder that repeats it would hide the loss in the same
   * place. The upload side must decide — split, skip, or report — from this flag.
   */
  readonly exceedsContentCap: boolean;
};

/** Where one live section sits in the file right now. */
export type StashFileIndexSectionRecord = {
  readonly heading: string;
  readonly lineStart: number;
  readonly lineEnd: number;
};

/*
FNXC:StashMemoryIndex 2026-12-06-01:55:
The entry carries TWO sets, not one hash, because the delete lever does not exist (see
`indexMemoryFileSections` in core for the server-side proof) and therefore growth is the only cost Fusion
can actually control. A whole-file hash would answer "did the file change" but would force re-publishing
every section of a file on every append — a daily memory file grows one section per append yet would cost
its whole row count each time. So:
- `live` — the section hashes the CURRENT parse produces, with their coordinates. This is the liveness set
  (a row is current iff its own hash is in here) and the coordinate source, because a curator rewrite moves
  a section's line numbers while its text — and so its hash — survives.
- `sent` — section hashes Stash has ACCEPTED. Publication is planned as `live - sent`, so an unchanged file
  publishes nothing (a daemon restart costs zero requests) and a changed file publishes only what it edited.
Superseded rows accumulate server-side and are dropped at read time; that accumulation is bounded by edits,
which is the strongest statement available without a delete route.
*/
export type StashFileIndexEntry = {
  /** sha256 of the whole file bytes this entry was built from. */
  readonly fileSha256: string;
  /** ISO-8601 instant of the last rebuild that reached this entry. */
  readonly indexedAt: string;
  /** Live sections by `content_sha256`; a repeated identical section keeps its first coordinates. */
  readonly live: Readonly<Record<string, StashFileIndexSectionRecord>>;
  /** `content_sha256` values Stash confirmed it accepted. */
  readonly sent: readonly string[];
};

/** Key-level manifest: one entry per file, never a merged blob an unrelated write could clobber. */
export type StashFileIndexManifest = {
  readonly version: 1;
  readonly files: Readonly<Record<string, StashFileIndexEntry>>;
};

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

/**
 * The `session_id` label for ONE memory file.
 *
 * Budget arithmetic, stated because it is the invariant: `prefix(10) + ":" + discriminator(<=24) + ":" +
 * readable(<=16) + ":" + hash(10)` = at most 63, so the 64-character ceiling is never reached by the hash
 * being cut. `readable` is cosmetic; uniqueness rests on the 10-hex sha1 of the full relative path.
 */
export function stashMemoryFileSessionId(discriminator: string, relPath: string): string {
  const disc = discriminator.trim().slice(0, 24) || "fusion";
  const base = (relPath.split("/").pop() ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 16);
  const hash = sha1(relPath).slice(0, 10);
  const label = `${STASH_MEMORY_FILE_SESSION_PREFIX}:${disc}:${base || "file"}:${hash}`;
  return label.slice(0, STASH_SESSION_ID_MAX_LENGTH);
}

/** Tier of one memory file: retired archive material is cold, everything else hot. */
export function memoryIndexTierFor(relPath: string): MemoryIndexTier {
  const base = relPath.split("/").pop() ?? relPath;
  return isArchiveMemoryFileName(base) ? "cold" : "hot";
}

/*
FNXC:StashFileIndex 2026-12-06-01:30:
The index scope is measured, not assumed. On this project the memory directory holds five hidden
`.bak-MEMORY-*.md` backups that qmd does NOT index: `qmd collection list` reports exactly 147 files while
`find` counts 152 `.md` files, and 152 - 147 = 5 = the hidden ones (measured 2026-12-06T01:2xZ). One of
those backups carries 569 `## ` sections of superseded `MEMORY.md` content, so whether they are in scope is
not a countery detail — a corpus of stale copies outranking the live file is precisely the recall defect the
index is supposed to remove. The rule therefore mirrors what the working index measures: a memory file is in
scope when its last path segment ends in `.md` and no path segment is hidden, which excludes dotfiles and
dot-directories alike and leaves the JSON manifest out by the extension test. The parity gate needs this
predicate spelled out: without it the gate reports permanent drift over files nothing will ever index.
*/

/**
 * Is this memory file part of the indexed corpus? Mirrors the measured qmd scope: visible `.md` files only.
 */
export function isMemoryFileIndexScope(relPath: string): boolean {
  const segments = relPath.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return false;
  const last = segments[segments.length - 1];
  if (!last.endsWith(".md")) return false;
  return segments.every((segment) => !segment.startsWith("."));
}

/**
 * Cut one memory file into index rows, in file order.
 *
 * Boundaries come from {@link parseMemoryFile}; line coordinates are derived from the parser's own line
 * arrays, so `lineStart`/`lineEnd` agree with the file the curator will rewrite. The preamble (front-matter,
 * title, blank lines before the first `## `) becomes a row only when it carries non-whitespace text — an
 * all-blank preamble would index nothing and would make row counts disagree with the curator's section count
 * for reasons that are not content.
 */
export function buildMemoryFileIndexRows(params: {
  relPath: string;
  content: string;
  fileSha256?: string;
}): MemoryIndexRow[] {
  const { relPath, content } = params;
  const fileSha256 = params.fileSha256 ?? sha256(content);
  const tier = memoryIndexTierFor(relPath);
  const parts = parseMemoryFile(content);
  const rows: MemoryIndexRow[] = [];

  const preambleText = parts.preamble.join(parts.newline);
  let cursor = 0;
  if (preambleText.trim().length > 0) {
    rows.push(
      makeRow({
        relPath,
        heading: "",
        sectionText: preambleText,
        lineStart: 1,
        lineEnd: parts.preamble.length,
        fileSha256,
        tier,
      }),
    );
  }
  cursor = parts.preamble.length;

  for (const section of parts.sections) {
    const lineStart = cursor + 1;
    const lineEnd = cursor + section.lines.length;
    cursor = lineEnd;
    rows.push(
      makeRow({
        relPath,
        heading: section.heading,
        sectionText: section.text,
        lineStart,
        lineEnd,
        fileSha256,
        tier,
      }),
    );
  }
  return rows;
}

function makeRow(input: {
  relPath: string;
  heading: string;
  sectionText: string;
  lineStart: number;
  lineEnd: number;
  fileSha256: string;
  tier: MemoryIndexTier;
}): MemoryIndexRow {
  return {
    sourcePath: input.relPath,
    heading: input.heading,
    lineStart: input.lineStart,
    lineEnd: input.lineEnd,
    content: input.sectionText,
    contentSha256: sha256(input.sectionText),
    fileSha256: input.fileSha256,
    tier: input.tier,
    exceedsContentCap: input.sectionText.length > STASH_EVENT_CONTENT_CHAR_CAP,
  };
}

/** An empty manifest, the shape a fresh install starts from. */
export function emptyStashFileIndexManifest(): StashFileIndexManifest {
  return { version: 1, files: {} };
}

/**
 * Replace one file's entry. Pure and key-level on purpose: the rebuild of one file must not rewrite the
 * entries of the others, which is how the append tool's per-file refresh stays safe beside the curator's
 * whole-file rewrite.
 */
export function withStashFileIndexEntry(
  manifest: StashFileIndexManifest,
  relPath: string,
  entry: StashFileIndexEntry,
): StashFileIndexManifest {
  return { version: 1, files: { ...manifest.files, [relPath]: entry } };
}

/** Drop one file's entry (the file was deleted or retired away); pure. */
export function withoutStashFileIndexEntry(
  manifest: StashFileIndexManifest,
  relPath: string,
): StashFileIndexManifest {
  if (!(relPath in manifest.files)) return manifest;
  const files = { ...manifest.files };
  delete files[relPath];
  return { version: 1, files };
}

/**
 * Is this row live? A row is live only while the manifest names the exact file generation it came from.
 * After a curator collapse or a roll-up the manifest entry moves, every older row reads as stale, and recall
 * answers from the new generation — the §8.2 "disposable index" property, enforced at read time because the
 * server offers no delete-by-label lever.
 */
export function isMemoryIndexRowCurrent(row: MemoryIndexRow, manifest: StashFileIndexManifest): boolean {
  const entry = manifest.files[row.sourcePath];
  return entry !== undefined && entry.live[row.contentSha256] !== undefined;
}

/**
 * What one rebuild must send: live sections Stash has never accepted, in file order, each content hash at
 * most once. Returns the entry that becomes true IF the publish succeeds — the caller must not install it
 * before `indexMemoryFileSections` answers `indexed`, because a sent-but-not-stored section is a row that
 * will never be re-published and the file goes permanently unsearchable with no error anywhere.
 */
export function planStashFileIndexPublish(input: {
  manifest: StashFileIndexManifest;
  rows: readonly MemoryIndexRow[];
  indexedAt: string;
}): { entry: StashFileIndexEntry; publish: readonly MemoryIndexRow[] } | undefined {
  const { manifest, rows, indexedAt } = input;
  const first = rows[0];
  if (!first) return undefined;
  const relPath = first.sourcePath;
  const prior = manifest.files[relPath];
  const sent = new Set(prior?.sent ?? []);
  const live: Record<string, StashFileIndexSectionRecord> = {};
  const publish: MemoryIndexRow[] = [];
  for (const row of rows) {
    if (live[row.contentSha256] === undefined) {
      live[row.contentSha256] = {
        heading: row.heading,
        lineStart: row.lineStart,
        lineEnd: row.lineEnd,
      };
    }
    if (!sent.has(row.contentSha256)) {
      sent.add(row.contentSha256);
      publish.push(row);
    }
  }
  const entry: StashFileIndexEntry = {
    fileSha256: first.fileSha256,
    indexedAt,
    live,
    sent: [...sent],
  };
  return { entry, publish };
}

/** Distinct live section hashes per path — the unit the parity gate counts on the index side. */
export function countDistinctIndexSectionsByPath(
  rows: readonly MemoryIndexRow[],
): Readonly<Record<string, number>> {
  const seen: Record<string, Set<string>> = {};
  for (const row of rows) {
    (seen[row.sourcePath] ??= new Set<string>()).add(row.contentSha256);
  }
  const counts: Record<string, number> = {};
  for (const [path, hashes] of Object.entries(seen)) counts[path] = hashes.size;
  return counts;
}

/** Rows per path, the count the parity gate compares against the disk. */
export function countMemoryIndexRowsByPath(
  rows: readonly MemoryIndexRow[],
): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.sourcePath] = (counts[row.sourcePath] ?? 0) + 1;
  return counts;
}

/** One file whose disk-side and index-side counts disagree. */
export type StashIndexDrift = {
  readonly sourcePath: string;
  readonly diskCount: number;
  readonly indexCount: number;
};

/** Closed verdict of the parity check; `drift` lists every disagreement, sorted for a stable diff. */
export type StashIndexParity = {
  readonly status: "match" | "drift";
  readonly filesChecked: number;
  readonly missingFromIndex: readonly string[];
  readonly extraInIndex: readonly string[];
  readonly mismatched: readonly StashIndexDrift[];
};

/**
 * The gate in §8.5 step 2, as a pure function: per file, the rows the disk should produce must equal the
 * rows the index holds. Absent-from-index and present-but-unknown-are-not-equal, so a file that vanished from
 * disk is reported as `extraInIndex` rather than silently dropped — an index row with no file behind it is
 * precisely the orphan `fn_memory_get` cannot resolve.
 */
export function evaluateStashIndexParity(input: {
  diskRowsByPath: Readonly<Record<string, number>>;
  indexRowsByPath: Readonly<Record<string, number>>;
}): StashIndexParity {
  const paths = new Set([...Object.keys(input.diskRowsByPath), ...Object.keys(input.indexRowsByPath)]);
  const missingFromIndex: string[] = [];
  const extraInIndex: string[] = [];
  const mismatched: StashIndexDrift[] = [];
  for (const sourcePath of [...paths].sort()) {
    const diskCount = input.diskRowsByPath[sourcePath];
    const indexCount = input.indexRowsByPath[sourcePath];
    if (diskCount === undefined) {
      extraInIndex.push(sourcePath);
      continue;
    }
    if (indexCount === undefined) {
      missingFromIndex.push(sourcePath);
      continue;
    }
    if (diskCount !== indexCount) mismatched.push({ sourcePath, diskCount, indexCount });
  }
  const status = missingFromIndex.length || extraInIndex.length || mismatched.length ? "drift" : "match";
  return {
    status,
    filesChecked: paths.size,
    missingFromIndex,
    extraInIndex,
    mismatched,
  };
}
