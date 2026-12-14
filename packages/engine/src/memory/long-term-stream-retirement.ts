/**
 * Bounded streaming retirement for long-term `MEMORY.md` files above the maintenance cost bound.
 *
 * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
 * RUFU-279 bounded maintenance cost by making the cost bound an ELIGIBILITY gate: above
 * `MEMORY_LONG_TERM_MAINTENANCE_MAX_BYTES` (8 MiB) the sweep refused to parse the file at all, so the
 * files that needed convergence most were exactly the ones the tool refused to open. Measured on
 * RunFusion 2026-11-22: a 19,011,892 B agent `MEMORY.md` (580x the 32,768 B budget, growing
 * +77,564 B over 43.6 h) carried `archives=0` and 50 `stage: "too-large"` failure rows in three days,
 * while its own breach rows testified `entryCount: 0` - the pass's own proof it never opened the file.
 * This module re-points the same number at the WORK: a bounded forward scan plans a legal whole-section
 * split without holding the file, the oldest region is appended verbatim into the dated cold tier with
 * a read-back proof per chunk, and the hot file shrinks through a verified temp rename - at most the
 * bound's worth of bytes per pass, continuing on later passes until the hot file descends under it.
 *
 * Every RUFU-279 / RUFU-665 invariant is preserved by construction, not by argument:
 * - the backup receipt covering the target is the caller's precondition, taken after the scanned bytes
 *   were read (this module performs no backup of its own);
 * - the moved region travels as BYTES, never re-rendered, never split inside a section;
 * - the cold tier is written and read back BEFORE the hot file shrinks;
 * - every retired chunk is proven in bytes read back from disk, and the whole move carries one length
 *   invariant: cold-tier growth equals `retireTo - retireFrom` (plus at most one separator newline);
 * - a concurrent append always wins (the streamed digest plus length re-verify before any write);
 * - refusal goes toward DUPLICATION, never loss: any failure after the cold append leaves the hot file
 *   byte-identical, and a retry that finds the region already in the cold tail RESUMES instead of
 *   re-appending.
 *
 * Bounded memory is a hard property of this module, asserted structurally by its test: it never calls
 * `readFile` on the target and never feeds target bytes to `parseMemoryFile`. The scan keeps O(1) state
 * per byte (a rolling line-boundary state machine plus the heading offsets it proves), the only
 * whole-region buffer it holds is the retire region itself (at most one per-pass bound's worth), and
 * every copy moves in chunks.
 *
 * The heading boundary rule is byte-rule-identical to `parseMemoryFile` (`trimmed.startsWith("## ")`
 * with a non-empty trimmed remainder) and to `parseHeadings` in `agents/agent-memory-index.ts`: ASCII
 * whitespace is trimmed, a UTF-8 continuation sequence is decoded far enough to classify it against
 * the code point's whitespace membership, and a heading is the whole LINE (offset = line start), so an
 * indented `## ` counts exactly where the index counts it. `memory-budget.test.ts` and
 * `long-term-stream-retirement.test.ts` pin the parity on a shared adversarial corpus.
 */
import { existsSync } from "node:fs";
import { createHash, randomUUID, type Hash } from "node:crypto";
import { open, rename, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MEMORY_LONG_TERM_RETIREMENT_CHUNK_BYTES } from "./memory-budget.js";

/*
 * Deliberate dependency shape (RUFU-1163): this module imports NOTHING from
 * `long-term-consolidation.ts`. The cold-tier preamble text is a parameter of
 * `applyStreamedLongTermRetirement`, supplied by the caller from `archiveMemoryPreamble` - the same
 * core-backed helper the whole-file path uses - so the two modules stay acyclic and the streaming
 * path cannot capture a core binding at import time (the RUFU-665 landing-fix lesson: no engine
 * module may render core memory text at import time).
 */

/** Why a scanned file produced no retirement work - a measured claim, never an eligibility refusal. */
export type StreamedRetirementNoWorkReason =
  /** The hot file is already within the convergence target. */
  | "within-target"
  /** The file holds fewer than two whole sections (preamble-only or one section): nothing movable. */
  | "fewer-than-two-movable-units"
  /** The oldest section alone exceeds the per-pass bound: no whole section fits inside it. */
  | "oldest-section-exceeds-pass-bound";

/**
 * The planned retirement for one scanned file: a contiguous, whole-section region
 * `[retireFrom, retireTo)` that leaves the hot file as `[0, retireFrom) + [retireTo, size)`.
 * Offsets are byte offsets of LINE starts, so a `\r\n` pair can never straddle the archive/hot edge
 * and no section is ever split.
 */
export type StreamedRetirementPlan = {
  /** Byte offset of the first `## ` heading line (the preamble stays hot). */
  retireFrom: number;
  /** Byte offset of the first section that stays hot (a heading line, or the end marker). */
  retireTo: number;
  /** `retireTo - retireFrom`; at most the per-pass bound, snapped back to a section boundary. */
  retireBytes: number;
  /** How many whole `## ` sections the region carries. */
  sectionsRetired: number;
  /** Whether the planned hot file lands within the convergence target after this pass. */
  converged: boolean;
  /** Set when no work is legal; mutually exclusive with a positive `retireBytes`. */
  noWorkReason: StreamedRetirementNoWorkReason | null;
};

/**
 * What ONE bounded forward scan establishes about a file. Memory used is O(heading count) for the
 * offsets plus O(1) for everything else - never O(file size).
 */
export type StreamedRetirementScan = {
  /** UTF-8 byte length counted by the scan, cross-checked against `stat`. */
  bytes: number;
  /** Exact `## ` section count, parity-pinned against `parseMemoryFile` / `parseHeadings`. */
  entryCount: number;
  /** Byte offset of the first heading line, or -1 when the file holds no heading. */
  firstHeadingOffset: number;
  /** Bytes of the oldest section (0 when the file holds no section at all). */
  oldestSectionBytes: number;
  /** Newline shape detected in the bytes (the archive matches the hot sibling's shape). */
  newline: string;
  /** SHA-256 hex of every byte read - the bounded analog of the whole-file change check. */
  digest: string;
  /** Byte offsets of every heading line, in file order. */
  headingOffsets: number[];
  /** The retirement plan derived from the offsets above and the injected bounds. */
  plan: StreamedRetirementPlan;
};

/** Outcome of one streamed retirement pass over one file. */
export type StreamedRetirementApplyResult = {
  outcome: "retired" | "refused";
  /**
   * Fixed failure stage when refused, mapped onto the EXISTING closed enum: chunk/append/rename
   * failure -> `write`, verify mismatch -> `verify`, unreadable or absent archive read -> `read`,
   * concurrent append -> `concurrent-write`. No new stage is introduced.
   */
  stage?: "read" | "write" | "verify" | "concurrent-write";
  /** Measured bytes before the pass (the scan's cross-checked length). */
  bytesBefore: number;
  /** Hot-file bytes after the pass (unchanged on a refusal). */
  bytesAfter: number;
  /** Whole sections that left the hot file into the cold tier. */
  sectionsRetired: number;
  /** Bytes that actually left the hot file (the retirement delta, never a collapse count). */
  retiredBytes: number;
  /** Whether this pass appended to the cold tier. */
  appendedToArchive: boolean;
  /** True when a prior pass's append was found verbatim in the cold tail and the append was skipped. */
  resumedFromPriorAppend: boolean;
  /** Log-safe description. Never enters a run-audit metadata row. */
  detail?: string;
};

/**
 * The UTF-8 code points JS `String.prototype.trim` treats as whitespace beyond ASCII, as byte
 * sequences. The scanner must classify these during its leading-whitespace phase or a line opening
 * with U+00A0 would count as a heading here while `parseMemoryFile` trims it away (and vice versa).
 */
function isUnicodeMemoryWhitespace(seq: number[]): boolean {
  const [b0] = seq;
  if (b0 === undefined) return false;
  if (b0 === 0xc2) return seq.length === 2 && seq[1] === 0xa0;
  if (b0 === 0xe1) return seq.length === 3 && seq[1] === 0x9a && seq[2] === 0x80;
  if (b0 === 0xe2) {
    if (seq.length !== 3) return false;
    if (seq[1] === 0x80) {
      return (seq[2] >= 0x80 && seq[2] <= 0x8a) || seq[2] === 0xa8 || seq[2] === 0xa9 || seq[2] === 0xaf;
    }
    return seq[1] === 0x81 && seq[2] === 0x9f;
  }
  if (b0 === 0xe3) return seq.length === 3 && seq[1] === 0x80 && seq[2] === 0x80;
  if (b0 === 0xef) return seq.length === 3 && seq[1] === 0xbb && seq[2] === 0xbf;
  return false;
}

/** Expected total length of a UTF-8 sequence from its lead byte, or 0 when the byte is invalid. */
function utf8SequenceLength(lead: number): number {
  if (lead >= 0xc0 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf7) return 4;
  return 0;
}

/*
 * Per-line heading state machine. Phases:
 * - "ws":   only whitespace (or a partial "## " prefix) seen so far; `prefix` counts how many of
 *           the three literal bytes `#`, `#`, ` ` have matched at the start of the trimmed line.
 * - "body": the full "## " prefix matched; `bodyNonWs` records whether any non-whitespace byte
 *           followed, which is exactly `trimmed.slice(3).trim()` being non-empty.
 * - "dead": the line can no longer be a heading; only its end still matters.
 * A UTF-8 sequence in flight (`seq`) is decoded incrementally so an arbitrarily long leading
 * whitespace run costs O(1) memory, the same guarantee the chunked read gives the file.
 */
type LineState = {
  phase: "ws" | "body" | "dead";
  prefix: number;
  bodyNonWs: boolean;
  seq: number[];
  seqLen: number;
};

function resetLine(state: LineState): void {
  state.phase = "ws";
  state.prefix = 0;
  state.bodyNonWs = false;
  state.seq = [];
  state.seqLen = 0;
}

/**
 * Feed one byte to the line state machine. Returns true when the byte completes a line that IS a
 * heading (the byte itself is the `\n` terminator); the caller records the line's start offset.
 */
function feedByte(state: LineState, byte: number): boolean {
  if (state.phase === "body") {
    if (byte <= 0x20) return false;
    if (byte < 0x80) {
      state.bodyNonWs = true;
      return false;
    }
    // Multibyte: classify against the Unicode whitespace set so a body of only U+00A0 stays empty.
    if (state.seqLen > 0) {
      state.seq.push(byte);
      if (state.seq.length >= state.seqLen) {
        if (!isUnicodeMemoryWhitespace(state.seq)) state.bodyNonWs = true;
        resetLineTail(state);
      }
      return false;
    }
    const len = utf8SequenceLength(byte);
    if (len === 0) {
      state.bodyNonWs = true;
      return false;
    }
    state.seq = [byte];
    state.seqLen = len;
    return false;
  }
  if (state.phase === "dead") return false;
  // phase === "ws"
  if (byte <= 0x20) {
    // ASCII whitespace. A partial "## " prefix broken by whitespace can never complete - EXCEPT the
    // prefix's own third byte, the literal space of "## ", which completes the prefix into "body".
    if (state.prefix === 2 && byte === 0x20) {
      state.prefix = 3;
      state.phase = "body";
      return false;
    }
    if (state.prefix > 0) state.phase = "dead";
    return false;
  }
  if (state.seqLen > 0) {
    // A UTF-8 sequence in flight during the whitespace phase: it is either whitespace (stay) or
    // content that breaks any partial prefix (dead).
    state.seq.push(byte);
    if (state.seq.length >= state.seqLen) {
      const ws = isUnicodeMemoryWhitespace(state.seq);
      resetLineTail(state);
      if (!ws) state.phase = "dead";
    }
    return false;
  }
  if (byte >= 0x80) {
    if (state.prefix > 0) {
      state.phase = "dead";
      return false;
    }
    const len = utf8SequenceLength(byte);
    if (len === 0) {
      state.phase = "dead";
      return false;
    }
    state.seq = [byte];
    state.seqLen = len;
    return false;
  }
  // ASCII content byte: compare against the literal "## " prefix.
  const expected = state.prefix === 2 ? 0x20 : 0x23; // '#' for prefix 0/1, ' ' for prefix 2
  if (byte === expected) {
    state.prefix += 1;
    if (state.prefix === 3) state.phase = "body";
    return false;
  }
  state.phase = "dead";
  return false;
}

/** Reset only the sequence bookkeeping (phase/prefix/bodyNonWs decisions are already made). */
function resetLineTail(state: LineState): void {
  state.seq = [];
  state.seqLen = 0;
}

/** Plan a retirement from heading offsets. Pure: no clock, no random, no filesystem beyond inputs. */
export function planStreamedRetirement(params: {
  bytes: number;
  headingOffsets: number[];
  hotTargetBytes: number;
  maxBytes: number;
}): StreamedRetirementPlan {
  const { bytes, headingOffsets, hotTargetBytes, maxBytes } = params;
  const noWork = (reason: StreamedRetirementNoWorkReason, converged: boolean): StreamedRetirementPlan => ({
    retireFrom: -1,
    retireTo: -1,
    retireBytes: 0,
    sectionsRetired: 0,
    converged,
    noWorkReason: reason,
  });

  if (bytes <= hotTargetBytes) return noWork("within-target", true);
  if (headingOffsets.length < 2) return noWork("fewer-than-two-movable-units", false);

  const retireFrom = headingOffsets[0]!;
  // Oldest section alone exceeds the per-pass bound: no whole section fits inside the bound, and the
  // region is contiguous from the first heading, so no later cut can rescue it either.
  const oldestSpan = headingOffsets[1]! - retireFrom;
  if (oldestSpan > maxBytes) return noWork("oldest-section-exceeds-pass-bound", false);

  /*
   * Split rule, the offset-form mirror of `planLongTermMemoryRollup`: the hot file keeps the preamble
   * plus the newest WHOLE sections that fit `hotTargetBytes`. The kept region `[headingOffsets[k],
   * bytes)` renders to exactly `firstHeading + (bytes - headingOffsets[k])` bytes (preamble bytes with
   * their terminators, plus the kept lines with their terminators - the same accounting
   * `renderMemoryFile` produces, pinned by the parity test against a real render). The earliest k that
   * fits is the mirror of the roll-up's `keepFrom`; the newest section always stays hot (k <= n-1),
   * because an empty hot file is a worse failure than a still-over-budget one.
   */
  const last = headingOffsets.length - 1;
  let keepFrom = last;
  while (keepFrom > 1 && firstHeadingOffsetFit(headingOffsets, keepFrom - 1, bytes, hotTargetBytes)) {
    keepFrom -= 1;
  }
  if (!firstHeadingOffsetFit(headingOffsets, last, bytes, hotTargetBytes)) keepFrom = last;

  /*
   * Cap the retire region at the per-pass bound, snapped BACKWARD to a whole-section boundary: a pass
   * never splits a section and never retires more than the bound. `retireTo` stays a heading offset
   * <= headingOffsets[last], so at least the newest section is always hot.
   */
  let retireTo = headingOffsets[keepFrom]!;
  if (retireTo - retireFrom > maxBytes) {
    let capped = -1;
    for (let j = 1; j <= keepFrom; j += 1) {
      if (headingOffsets[j]! - retireFrom <= maxBytes) capped = j;
      else break;
    }
    if (capped < 1) return noWork("oldest-section-exceeds-pass-bound", false);
    retireTo = headingOffsets[capped]!;
  }

  const sectionsRetired = headingOffsets.filter((offset) => offset < retireTo).length;
  const plannedHotBytes = retireFrom + (bytes - retireTo);
  return {
    retireFrom,
    retireTo,
    retireBytes: retireTo - retireFrom,
    sectionsRetired,
    converged: plannedHotBytes <= hotTargetBytes,
    noWorkReason: null,
  };
}

/** Does keeping sections `[k, n)` land the hot file within the target? k = -1 keeps everything. */
function firstHeadingOffsetFit(
  headingOffsets: number[],
  k: number,
  bytes: number,
  hotTargetBytes: number,
): boolean {
  const firstHeading = headingOffsets[0]!;
  const keptStart = k < 0 ? bytes : headingOffsets[k]!;
  return firstHeading + (bytes - keptStart) <= hotTargetBytes;
}

/** SHA-256 of every byte of a file, read in bounded chunks. Never holds the file. */
async function streamDigest(path: string, chunkBytes: number): Promise<string> {
  const hash = createHash("sha256");
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(chunkBytes);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, chunkBytes, undefined);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

/** Read the byte range `[start, start + length)` of a file into one bounded buffer, chunked reads. */
async function readRange(handle: FileHandle, start: number, length: number, chunkBytes: number): Promise<Buffer> {
  const out = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const want = Math.min(chunkBytes, length - filled);
    const { bytesRead } = await handle.read(out, filled, want, start + filled);
    if (bytesRead === 0) throw new Error(`short read at offset ${start + filled} of ${length}`);
    filled += bytesRead;
  }
  return out;
}

/** Copy `[srcStart, srcStart + length)` from one handle to `dstStart` in another, in chunks. */
async function copyRange(
  src: FileHandle,
  dst: FileHandle,
  srcStart: number,
  dstStart: number,
  length: number,
  chunkBytes: number,
  hash: Hash,
): Promise<void> {
  const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(1, length)));
  let copied = 0;
  while (copied < length) {
    const want = Math.min(chunkBytes, length - copied);
    const { bytesRead } = await src.read(buffer, 0, want, srcStart + copied);
    if (bytesRead === 0) throw new Error(`short copy at offset ${srcStart + copied}`);
    const chunk = buffer.subarray(0, bytesRead);
    await dst.write(chunk, 0, bytesRead, dstStart + copied);
    hash.update(chunk);
    copied += bytesRead;
  }
}

/**
 * Bounded forward scan of one long-term memory file: byte length (cross-checked against `stat`), the
 * exact `## ` section count, heading offsets, newline shape, a running digest, and the retirement plan.
 * Memory stays independent of file size: the scan is a per-byte state machine over chunked reads.
 */
export async function scanLongTermMemoryFile(params: {
  path: string;
  chunkBytes?: number;
  hotTargetBytes: number;
  maxBytes: number;
}): Promise<StreamedRetirementScan> {
  const chunkBytes = params.chunkBytes ?? MEMORY_LONG_TERM_RETIREMENT_CHUNK_BYTES;
  const statBefore = await stat(params.path);
  const handle = await open(params.path, "r");
  const hash = createHash("sha256");
  const headingOffsets: number[] = [];
  const state: LineState = { phase: "ws", prefix: 0, bodyNonWs: false, seq: [], seqLen: 0 };
  let bytes = 0;
  let lineStart = 0;
  let prevWasCr = false;
  let crlfSeen = false;

  try {
    const buffer = Buffer.allocUnsafe(chunkBytes);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, chunkBytes, undefined);
      if (bytesRead === 0) break;
      for (let i = 0; i < bytesRead; i += 1) {
        const byte = buffer[i]!;
        const offset = bytes;
        bytes += 1;
        hash.update(buffer.subarray(i, i + 1));
        if (byte === 0x0a) {
          if (prevWasCr) crlfSeen = true;
          // A heading is proven at its terminating newline: record the LINE start (indentation stays
          // part of the retired region, exactly where `parseMemoryFile` starts the section).
          if (state.phase === "body" && state.bodyNonWs) headingOffsets.push(lineStart);
          prevWasCr = false;
          lineStart = offset + 1;
          resetLine(state);
          continue;
        }
        prevWasCr = byte === 0x0d;
        feedByte(state, byte);
      }
    }
    // A file without a trailing newline: its final line never sees a `\n`, so prove it at EOF.
    if (lineStart < bytes && state.phase === "body" && state.bodyNonWs) headingOffsets.push(lineStart);
  } finally {
    await handle.close();
  }

  if (bytes !== statBefore.size) {
    throw new Error(
      `streamed memory scan counted ${bytes} bytes but stat reports ${statBefore.size}; the file changed mid-scan`,
    );
  }

  const newline = crlfSeen ? "\r\n" : "\n";
  const entryCount = headingOffsets.length;
  const firstHeadingOffset = entryCount > 0 ? headingOffsets[0]! : -1;
  const oldestSectionBytes =
    entryCount === 0 ? 0 : entryCount === 1 ? bytes - firstHeadingOffset : headingOffsets[1]! - firstHeadingOffset;
  const plan = planStreamedRetirement({
    bytes,
    headingOffsets,
    hotTargetBytes: params.hotTargetBytes,
    maxBytes: params.maxBytes,
  });

  return {
    bytes,
    entryCount,
    firstHeadingOffset,
    oldestSectionBytes,
    newline,
    digest: hash.digest("hex"),
    headingOffsets,
    plan,
  };
}

/**
 * Apply one planned streamed retirement: re-verify the scanned bytes, append the region to the cold
 * tier with a read-back proof per chunk, then shrink the hot file through a verified temp rename.
 *
 * Ordering is load-bearing and mirrors the whole-file path's doctrine: the caller's backup receipt
 * (taken after the scan) is the precondition -> re-verify length + digest -> cold tier first -> hot
 * shrink last. Every refusal leaves the hot file byte-identical; a refusal AFTER the cold append fails
 * toward duplication (the region briefly exists in both files), which an operator can see and repair,
 * and a retry that finds the region already in the cold tail resumes instead of duplicating it again.
 */
export async function applyStreamedLongTermRetirement(params: {
  path: string;
  scan: StreamedRetirementScan;
  archivePath: string;
  /**
   * Cold-tier preamble bytes for a freshly created archive, in the source newline shape. Supplied by
   * the caller from `archiveMemoryPreamble` so the filename/preamble authority stays in the modules
   * that own it and this module stays acyclic.
   */
  archivePreamble: string;
  chunkBytes?: number;
  /**
   * Optional observability seam: invoked once per successfully verified archive chunk, with the
   * 1-based chunk count. Production callers omit it; tests use it to prove more than one verify cycle
   * ran on a multi-chunk fixture without spying on the filesystem.
   */
  onChunkVerified?: (chunksVerified: number) => void;
  /**
   * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
   * Runs after the cold append is proven and the shrink temp is complete, immediately BEFORE the
   * pre-rename size re-stat. It exists so a regression test can land a concurrent author's bytes
   * exactly in the window the pre-rename re-stat guards; it must never change the apply's decisions.
   */
  beforeRename?: () => Promise<void>;
}): Promise<StreamedRetirementApplyResult> {
  const chunkBytes = params.chunkBytes ?? MEMORY_LONG_TERM_RETIREMENT_CHUNK_BYTES;
  const { path, scan, archivePath } = params;
  const { retireFrom, retireTo, retireBytes, sectionsRetired } = scan.plan;
  const plannedHotBytes = retireFrom + (scan.bytes - retireTo);

  const refused = (
    stage: NonNullable<StreamedRetirementApplyResult["stage"]>,
    detail: string,
  ): StreamedRetirementApplyResult => ({
    outcome: "refused",
    stage,
    bytesBefore: scan.bytes,
    bytesAfter: scan.bytes,
    sectionsRetired: 0,
    retiredBytes: 0,
    appendedToArchive: false,
    resumedFromPriorAppend: false,
    detail,
  });

  let tempPath: string | null = null;
  try {
    /*
     * Re-verify: the bounded analog of the whole-file `current !== item.original` check. A concurrent
     * append always changes size (RUFU-965's write path appends), and any other change moves the
     * digest; either refuses BEFORE the cold tier is touched.
     */
    const statNow = await stat(path);
    if (statNow.size !== scan.bytes) {
      return refused("concurrent-write", `hot file size moved (${statNow.size} vs scanned ${scan.bytes})`);
    }
    const digestNow = await streamDigest(path, chunkBytes);
    if (digestNow !== scan.digest) {
      return refused("concurrent-write", "hot file digest moved between scan and apply");
    }

    // The retire region is the only whole-region buffer this module holds: at most the per-pass bound.
    const source = await open(path, "r");
    const region = await readRange(source, retireFrom, retireBytes, chunkBytes);
    await source.close();

    /*
     * Cold tier: named and placed by the caller through core's `archiveMemoryFileName` (never here, so
     * the filename authority stays one). A fresh file gets core's preamble in the SOURCE newline shape;
     * an existing file is only ever appended to at EOF, its prior bytes untouched.
     */
    const archiveExisted = existsSync(archivePath);
    let archiveSize: number;
    if (!archiveExisted) {
      await writeFile(archivePath, params.archivePreamble, "utf8");
      archiveSize = Buffer.byteLength(params.archivePreamble, "utf8");
    } else {
      archiveSize = (await stat(archivePath)).size;
    }

    // Retry idempotence: a pass that failed between append and shrink must RESUME, not re-append the
    // bound's worth of bytes into the archive on every tick. Compare the cold tail against the planned
    // region over the bounded range of its last `retireBytes` bytes; the comparison itself is the
    // disk-read proof for the resumed case.
    let resumed = false;
    if (archiveExisted && archiveSize >= retireBytes) {
      const probe = await open(archivePath, "r");
      try {
        const tail = await readRange(probe, archiveSize - retireBytes, retireBytes, chunkBytes);
        resumed = tail.equals(region);
      } finally {
        await probe.close();
      }
    }

    // Separator: the region starts at a heading line and ends at a line boundary (its last byte is a
    // newline because `retireTo` is a line start), so a normal append needs none. A hand-edited cold
    // file without a trailing newline gets exactly one separator; the growth invariant accounts for it.
    let separatorBytes = 0;
    // `appended` names THIS pass's append only: a resumed pass proves the region already cold and
    // appended nothing, so the row must read false even though the region is in the cold tier.
    let appended = false;
    if (!resumed) {
      if (archiveSize > 0) {
        const probe = await open(archivePath, "r");
        try {
          const lastByte = Buffer.alloc(1);
          await probe.read(lastByte, 0, 1, archiveSize - 1);
          if (lastByte[0] !== 0x0a) separatorBytes = Buffer.byteLength(scan.newline, "utf8");
        } finally {
          await probe.close();
        }
      }
      const expectedGrowth = separatorBytes + retireBytes;
      const archive = await open(archivePath, "a+");
      try {
        // The separator is written FIRST, in append mode: O_APPEND lands it at the current EOF, which
        // is exactly the byte after the existing tail. Skipping this and jumping `writePos` past the
        // separator would desynchronize every subsequent write from its read-back position.
        if (separatorBytes > 0) await archive.write(Buffer.from(scan.newline, "utf8"));
        let writePos = archiveSize + separatorBytes;
        for (let offset = 0; offset < retireBytes; offset += chunkBytes) {
          const chunk = region.subarray(offset, Math.min(offset + chunkBytes, retireBytes));
          // Append-mode write: O_APPEND positions every write at the current EOF, which is exactly
          // `writePos`. An explicit offset here would be IGNORED by O_APPEND and would desynchronize
          // the read-back position from the written bytes.
          await archive.write(chunk);
          // Per-chunk proof: read the appended range back and require exact byte equality before the
          // next chunk is written, so every retired section is proven in bytes read back from disk.
          const readBack = Buffer.allocUnsafe(chunk.length);
          const { bytesRead } = await archive.read(readBack, 0, chunk.length, writePos);
          if (bytesRead !== chunk.length || !readBack.subarray(0, bytesRead).equals(chunk)) {
            return refused("verify", `cold tier read-back mismatch at offset ${offset} of the retire region`);
          }
          params.onChunkVerified?.(offset / chunkBytes + 1);
          writePos += chunk.length;
        }
      } finally {
        await archive.close();
      }
      const archiveStat = await stat(archivePath);
      if (archiveStat.size !== archiveSize + expectedGrowth) {
        return refused(
          "verify",
          `cold tier growth ${archiveStat.size - archiveSize} != planned ${expectedGrowth}`,
        );
      }
      appended = true;
    }

    /*
     * Hot shrink: build the new hot file in a temp file in the SAME directory from bytes read at
     * shrink time, verify its read-back length and digest, re-stat the source immediately before the
     * rename, then rename atomically. A rename failure leaves the hot file untouched (the cold tier
     * keeps the region: duplication, not loss).
     */
    tempPath = join(dirname(path), `.memory-shrink-${randomUUID()}.tmp`);
    const shrinkHash = createHash("sha256");
    const shrinkSrc = await open(path, "r");
    const shrinkDst = await open(tempPath, "w");
    try {
      await copyRange(shrinkSrc, shrinkDst, 0, 0, retireFrom, chunkBytes, shrinkHash);
      await copyRange(shrinkSrc, shrinkDst, retireTo, retireFrom, scan.bytes - retireTo, chunkBytes, shrinkHash);
    } finally {
      await shrinkSrc.close();
      await shrinkDst.close();
    }

    const tempStat = await stat(tempPath);
    if (tempStat.size !== plannedHotBytes) {
      await rm(tempPath, { force: true });
      tempPath = null;
      return refused("verify", `shrink temp length ${tempStat.size} != planned ${plannedHotBytes}`);
    }
    const tempDigest = await streamDigest(tempPath, chunkBytes);
    if (tempDigest !== shrinkHash.digest("hex")) {
      await rm(tempPath, { force: true });
      tempPath = null;
      return refused("verify", "shrink temp read-back digest mismatch");
    }

    // The source must still be the scanned bytes at the moment of the rename: an append landing after
    // the cold append wins, and the rename is refused (the temp is discarded, the hot file untouched).
    if (params.beforeRename) await params.beforeRename();
    const statFinal = await stat(path);
    if (statFinal.size !== scan.bytes) {
      await rm(tempPath, { force: true });
      tempPath = null;
      return refused("concurrent-write", `hot file moved before rename (${statFinal.size} vs ${scan.bytes})`);
    }
    await rename(tempPath, path);
    tempPath = null;

    const afterStat = await stat(path);
    if (afterStat.size !== plannedHotBytes) {
      // Same exposure as the whole-file path's post-write verify: the shrink landed but cannot be
      // proven; the row records it and the next pass re-measures.
      return {
        outcome: "refused",
        stage: "verify",
        bytesBefore: scan.bytes,
        bytesAfter: afterStat.size,
        sectionsRetired: 0,
        retiredBytes: 0,
        appendedToArchive: appended,
        resumedFromPriorAppend: resumed,
        detail: `post-rename length ${afterStat.size} != planned ${plannedHotBytes}`,
      };
    }

    return {
      outcome: "retired",
      bytesBefore: scan.bytes,
      bytesAfter: plannedHotBytes,
      sectionsRetired,
      retiredBytes: retireBytes,
      appendedToArchive: appended,
      resumedFromPriorAppend: resumed,
    };
  } catch (error) {
    if (tempPath) await rm(tempPath, { force: true }).catch(() => undefined);
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // An unreadable or absent archive read is a `read` cause; everything else in this path is a write.
    const stage: NonNullable<StreamedRetirementApplyResult["stage"]> = code === "ENOENT" ? "read" : "write";
    return refused(stage, error instanceof Error ? error.message : String(error));
  }
}