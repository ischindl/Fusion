/**
 * Loss-free consolidation and default-on maintenance for long-term `MEMORY.md` files.
 *
 * FNXC:MemoryBudget 2026-09-29-23:56:
 * RUFU-279: `MEMORY.md` grew to 594,273 bytes / 306 entries while the run-audit store held zero
 * `memory:*` rows. Three separate facts produced that divergence, and this module exists because of
 * the third one: `MemoryConsolidationService` (despite the name, and despite the `Memory Keeper` lane
 * that runs it) maintains the knowledge graph, recall records, and semantics — it never reads
 * `MEMORY.md`. There was no code path at all that consolidated the durable memory file, and the only
 * writer of long-term memory (`fn_memory_append`) appends blindly, so the file could only grow.
 *
 * The two hard properties of this maintenance path:
 *
 * 1. DETERMINISTIC — no LLM, no summarization, no judgment. Exact-duplicate collapse is a pure function
 *    of the file's bytes, so a re-run on unchanged input reproduces byte-identical output and the
 *    whole sweep is testable without a model, a provider, or an operator toggle.
 * 2. LOSS-FREE — nothing an author wrote is ever discarded or rewritten. Only sections that are exact
 *    duplicates collapse to one copy, and a same-heading/different-body pair is a conflict that is
 *    COUNTED and left alone, because deciding which of two different notes wins is an author's
 *    decision, not a maintenance pass's.
 *
 * And one ordering invariant: no rewrite happens unless a backup covering that file succeeded in the
 * same sweep, taken after the bytes were read. The backup is also what makes "loss-free" auditable —
 * if a collapse is ever disputed, the pre-rewrite file is on disk.
 *
 * FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665):
 * RUFU-279 shipped the DETECTION half of this contract and stopped at a demonstrable dead end: the only
 * legal shrink was an exact-duplicate collapse, so a file whose sections are all distinct could be
 * reported over budget forever and could never converge. This module now owns the CONVERGENCE half too,
 * with a second hard property added to the two above:
 *
 * 3. CONVERGENT WITHOUT EDITING. When collapsing duplicates cannot reach the budget, whole `## `
 *    sections are RETIRED out of the hot file into a dated cold-tier file beside it
 *    (`ARCHIVE-YYYY-MM-DD.md`), byte-for-byte and in append order. Retirement is a move, never a
 *    rewrite: no summarization, no merging, no rewording, no split section, and no LLM in the loop --
 *    the module stays deterministic and its loss-freedom stays provable by comparing bytes.
 *
 * Two rules keep the cold tier from becoming a new problem. It is REACHABLE: the file is enumerated,
 * indexed, and returned by `fn_memory_search` / `fn_memory_get`, so retiring a note costs it its prompt
 * slot and nothing else (only the injected prompt index deliberately stays hot-file-only). And it is
 * NEVER A MAINTENANCE TARGET: `discoverLongTermMemoryTargets` only ever lists `MEMORY.md` paths, so the
 * convergence loop cannot simply relocate the ceiling onto a file that keeps growing. That is why the
 * archive is a flat sibling in the same directory rather than a subdirectory, and dated rather than one
 * perpetually-appended `ARCHIVE.md`.
 */
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createMemoryBackupManager, isMemoryBackupCapacityRefusal, memoryLongTermPath, MEMORY_ARCHIVE_PREAMBLE_LINES } from "@fusion/core";
import type { ProjectSettings, UnmanagedMemoryCopyFinding } from "@fusion/core";
import {
  MEMORY_LONG_TERM_BYTE_BUDGET,
  MEMORY_LONG_TERM_HOT_TARGET_BYTES,
  MEMORY_LONG_TERM_MAINTENANCE_MAX_BYTES,
  archiveMemoryFileName,
  clampMemoryKeepingNewest,
  countMemoryEntries,
  evaluateLongTermMemoryWrite,
  parseMemoryFile,
  renderMemoryFile,
  type LongTermMemoryScope,
  type LongTermMemoryWriteDecision,
  type MemorySection,
} from "./memory-budget.js";
/*
FNXC:MemoryRenderTruth 2026-12-17-23:20 (RUFU-822):
The maintenance pass now reports what the agent ACTUALLY RECEIVES, not only what is on disk. The
render-truth inputs are the SAME pure functions the shipped renders consume: the relocated order-aware
clamp + notice figures (`clampMemoryKeepingNewest` via memory-budget.ts), the shipped combined-index
fit (`fitMemoryIndexFromRoot` - the exact entry `buildMemoryIndex` wraps), and the single-section fit
(`fitMemoryHeadingIndex`). Import direction stays clean: `agents/agent-memory-index.ts` imports only
node built-ins, so this module pulls no prompt machinery in, and `memory-limits.ts` is a dependency-free
leaf. The over-budget row gains ids/counts/fixed enums only - never headings, entry text, paths, or
error prose - and an absent count means "not measured", never "nothing dropped" (see docs/run-audit.md).
*/
import { fitMemoryHeadingIndex, fitMemoryIndexFromRoot, sanitizeAgentMemoryId } from "../agents/agent-memory-index.js";
import { MAX_MEMORY_LENGTH } from "../agents/memory-limits.js";
/*
FNXC:MemoryRenderTruth 2026-12-17-23:20 (RUFU-822):
The NAMED budget for the project-scope single-section fit: the shipped floor of
`Math.max(512, options.memoryCapChars)` in the chat project-memory branch
(`agents/agent-instructions.ts`). The chat cap is a per-session setting, so the row measures the floor
the render can never go below; the actual session budget may be larger. Unit: BYTES (every index
count on this row is bytes; the agent-inline counts are characters - the units never mix inside one
row, and docs/run-audit.md names the unit per key).
*/
export const PROJECT_MEMORY_INDEX_BUDGET_BYTES = 512;
/*
 * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
 * The bounded streaming retirement path for files above the cost bound. The import direction is one-way
 * (consolidation -> streaming): the streaming module imports nothing from this file, so the two cannot
 * form an import cycle and the streaming path can never capture a core binding at import time.
 */
import {
  applyStreamedLongTermRetirement,
  scanLongTermMemoryFile,
  type StreamedRetirementScan,
} from "./long-term-stream-retirement.js";
/** Run-audit event names owned by this module (declared in `util/run-audit.ts`). */
export const LONG_TERM_MEMORY_AUDIT_EVENTS = {
  overBudget: "memory:long-term-over-budget",
  consolidated: "memory:long-term-consolidated",
  failed: "memory:long-term-consolidation-failed",
} as const;

/** Result of consolidating one file's content in memory. */
export type LongTermMemoryConsolidationPlan = {
  /** Consolidated content — identical to the input when nothing collapsed. */
  content: string;
  changed: boolean;
  entriesBefore: number;
  entriesAfter: number;
  /** Section occurrences dropped because an earlier section was their exact duplicate. */
  duplicateSectionsCollapsed: number;
  /** Sections retained under a heading that also holds a different-bodied sibling: counted, never resolved. */
  conflictsRetained: number;
};

/**
 * Collapse exactly duplicated `## ` sections.
 *
 * FNXC:MemoryBudget 2026-09-29-23:56:
 * RUFU-279 — duplicates are real in production: the append tool writes `\n${content}\n` for every
 * call, so the same lesson recorded twice is present twice, and a 306-entry file is largely re-appended
 * restatements. The identity rule is deliberately narrow: the same heading modulo case and internal
 * whitespace AND the same body modulo per-line trailing whitespace and trailing blank lines. Anything
 * looser (semantic similarity, paraphrase, "same topic") would let a maintenance pass decide that two
 * different sentences mean the same thing, which is the exact judgment this task forbids.
 *
 * The first occurrence wins positionally so the file's reading order is stable, and every untouched
 * section is re-emitted from its raw source lines, so an unchanged file round-trips byte-identically.
 */
export function consolidateLongTermMemoryContent(content: string): LongTermMemoryConsolidationPlan {
  const parts = parseMemoryFile(content);
  const seen = new Map<string, string>();
  const retained: MemorySection[] = [];
  let collapsed = 0;

  for (const section of parts.sections) {
    const key = `${section.normalizedHeading}\u0000${section.normalizedBody}`;
    if (seen.has(key)) {
      // An exact duplicate of an already-retained section: dropping it loses nothing, but prove it
      // before trusting the render, so a parser bug cannot silently drop a non-duplicate section.
      const survivor = seen.get(key)!;
      if (!retained.some((kept) => kept.text === survivor)) {
        throw new Error(
          `memory:long-term-consolidation lost the surviving twin of section "${section.heading}"`,
        );
      }
      collapsed += 1;
      continue;
    }
    seen.set(key, section.text);
    retained.push(section);
  }

  const output = renderMemoryFile(parts, retained);
  assertSectionsRetained(retained, output, parts.newline);

  return {
    content: output,
    changed: output !== content,
    entriesBefore: parts.sections.length,
    entriesAfter: retained.length,
    duplicateSectionsCollapsed: collapsed,
    conflictsRetained: countHeadingConflicts(retained),
  };
}

/** Same-heading groups holding more than one distinct body — retained, and reported so an author can merge them. */
function countHeadingConflicts(sections: MemorySection[]): number {
  const bodiesByHeading = new Map<string, Set<string>>();
  for (const section of sections) {
    const bodies = bodiesByHeading.get(section.normalizedHeading) ?? new Set<string>();
    bodies.add(section.normalizedBody);
    bodiesByHeading.set(section.normalizedHeading, bodies);
  }
  let conflicts = 0;
  for (const section of sections) {
    if ((bodiesByHeading.get(section.normalizedHeading)?.size ?? 0) > 1) conflicts += 1;
  }
  return conflicts;
}

/** Loss guard: every retained section must still appear verbatim in the rendered output. */
function assertSectionsRetained(retained: MemorySection[], output: string, newline: string): void {
  for (const section of retained) {
    if (!output.includes(section.lines.join(newline))) {
      throw new Error(`memory:long-term-consolidation dropped retained section "${section.heading}"`);
    }
  }
}

/*
FNXC:MemoryBudget 2026-11-20-10:20 (RUFU-665):
Preamble of a cold-tier file. The TEXT is core's (`MEMORY_ARCHIVE_PREAMBLE_LINES`), because the lane that
lists these files and the lane that writes them must agree on what a cold file is; only the newline
rendering stays here. Deliberately clock-free: the DATE lives in the filename (`ARCHIVE-YYYY-MM-DD.md`),
so the same input bytes produce a byte-identical archive body whenever the roll-up runs, which is what
makes "a re-run after a partial failure is idempotent" provable rather than hoped for. The wording is the
contract a future reader needs: this text is verbatim author content, it is searchable, and it is not in
the prompt.
*/
/**
 * The exact bytes a newly-created cold-tier file starts with (LF form; a CRLF source renders CRLF).
 *
 * FNXC:MemoryBudget 2026-11-20-12:48 (RUFU-665 landing fix, CEO lane):
 * This is a function, not an eagerly-rendered module constant, and the shape it replaces was a real defect,
 * not a style choice. The module aliased core's `MEMORY_ARCHIVE_PREAMBLE_LINES` into a module-level `const`
 * and called `.join()` on it at import time. Entered through `self-healing.ts` (the order the `engine-core`
 * gate exercises), that `@fusion/core` binding is not initialized while this module evaluates, so the alias
 * captured `undefined`: seven gate test files died at IMPORT time with
 * `Cannot read properties of undefined (reading 'join')`, and the two roll-up sites that read the same alias
 * would have thrown at RUNTIME on the identical premise. Reading the imported binding inside a function is
 * sound - by call time core is fully evaluated, and ESM live bindings then carry the true value. The rule
 * this encodes: no engine module may render core memory text at import time.
 */
export function archiveMemoryPreamble(newline = "\n"): string {
  return `${MEMORY_ARCHIVE_PREAMBLE_LINES.join(newline)}${newline}`;
}

/** Result of planning a byte-quota roll-up over one file's content. */
export type LongTermMemoryRollupPlan = {
  /** Hot-file content after the move — identical to the input when nothing moved. */
  content: string;
  /** Cold-tier body: deterministic preamble + every moved section, verbatim. `null` when nothing moved. */
  archivedContent: string | null;
  /**
   * The moved sections themselves. Maintenance needs the SECTIONS, not the rendered body, because a
   * same-day re-run must merge into an archive that already exists; re-parsing `archivedContent` would
   * reintroduce the blank-line-normalizing artifacts the merge helper would then treat as new text.
   */
  archivedSections: MemorySection[];
  changed: boolean;
  /** Whether the hot output is within `targetBytes`; false means the breach is reported, not hidden. */
  converged: boolean;
  sectionsBefore: number;
  sectionsAfter: number;
  /** Whole `## ` sections moved out of the hot file. */
  rolledUpSections: number;
  /** Bytes removed from the hot file by the move (`bytesBefore - bytesAfter`). */
  rolledUpBytes: number;
  bytesBefore: number;
  bytesAfter: number;
};

function linesByteLength(lines: string[]): number {
  let sum = 0;
  for (const line of lines) sum += Buffer.byteLength(line, "utf8");
  return sum;
}

/**
 * Plan a loss-free byte-quota roll-up: keep the newest whole sections that fit `targetBytes`, move the
 * earlier whole sections verbatim into a cold-tier body.
 *
 * FNXC:MemoryBudget 2026-11-20-10:20 (RUFU-665):
 * RUFU-279's collapse is the only shrink it knows, and on the measured production shape (594,273 B /
 * 306 entries, every section distinct) it moves zero bytes — the repo's own test asserted that dead
 * end (`stillOverBudget: true`, all sections retained). This planner is the missing convergent half,
 * built from three constraints that survive the obvious shortcuts:
 *
 * 1. WHOLE SECTIONS ONLY, UNEDITED. A section is the unit an author wrote and the unit the memory
 *    index renders, so the split point is between sections, never inside one. Nothing is shortened,
 *    merged, reordered, or reworded — an LLM digest cannot prove which memory was still needed, and a
 *    truncated section is content loss wearing a size fix.
 * 2. NEWEST STAYS HOT. The file's order is append order, so the tail is the working set the operator
 *    is actually reasoning about; "oldest first out" needs no timestamps because the contract is
 *    append-only. The newest section stays even when it alone exceeds the target, because an empty hot
 *    file is a worse failure than a still-over-budget one — and that case reports `converged: false`
 *    rather than pretending.
 * 3. THE MOVE IS ONLY LOSS-FREE IF IT IS PROVEN. Every kept and every moved section's raw lines must
 *    appear verbatim in one of the two outputs, and the incremental byte accounting is cross-checked
 *    against a real render before anything is returned. A planner that could silently misplace a
 *    section would be strictly worse than the non-converging sweep it replaces.
 *
 * Determinism: the result is a pure function of the input bytes and `targetBytes` — no clock, no
 * random, no filesystem — so re-planning unchanged bytes returns byte-identical outputs.
 */
export function planLongTermMemoryRollup(params: { content: string; targetBytes: number }): LongTermMemoryRollupPlan {
  const targetBytes = Math.max(0, Math.floor(params.targetBytes));
  const parts = parseMemoryFile(params.content);
  const bytesBefore = Buffer.byteLength(params.content, "utf8");

  const noop = (converged: boolean): LongTermMemoryRollupPlan => ({
    content: params.content,
    archivedContent: null,
    archivedSections: [],
    changed: false,
    converged,
    sectionsBefore: parts.sections.length,
    sectionsAfter: parts.sections.length,
    rolledUpSections: 0,
    rolledUpBytes: 0,
    bytesBefore,
    bytesAfter: bytesBefore,
  });

  // Nothing to do: already within the target, or there is no whole section that could be moved. A
  // preamble-only file has no author entry to move, so it is reported not-converged, never rewritten.
  if (bytesBefore <= targetBytes) return noop(true);
  if (parts.sections.length <= 1) return noop(false);

  /*
   * Incremental byte accounting instead of re-rendering per candidate: the production file is
   * hundreds of sections and multi-megabyte, and `renderMemoryFile` per probe would make the walk
   * O(sections x file). The formula mirrors `renderMemoryFile` exactly — every line, one separator
   * between adjacent lines, plus the restored closing line break — and the chosen split is verified
   * against a real render below, so a drift here fails loudly instead of mis-planning.
   */
  const nlBytes = Buffer.byteLength(parts.newline, "utf8");
  const trailingBytes = parts.trailingNewline ? nlBytes : 0;
  const preambleLines = parts.preamble.length;
  const preambleBytes = linesByteLength(parts.preamble);
  const renderedBytes = (extraLines: number, extraBytes: number): number => {
    const totalLines = preambleLines + extraLines;
    if (totalLines === 0) return trailingBytes;
    return preambleBytes + extraBytes + nlBytes * (totalLines - 1) + trailingBytes;
  };

  let keepFrom = parts.sections.length - 1;
  let keptLines = parts.sections[keepFrom]!.lines.length;
  let keptBytes = linesByteLength(parts.sections[keepFrom]!.lines);
  for (let index = keepFrom - 1; index >= 0; index -= 1) {
    const candidate = parts.sections[index]!;
    const candidateLines = keptLines + candidate.lines.length;
    const candidateBytes = keptBytes + linesByteLength(candidate.lines);
    if (renderedBytes(candidateLines, candidateBytes) > targetBytes) break;
    keepFrom = index;
    keptLines = candidateLines;
    keptBytes = candidateBytes;
  }

  const moved = parts.sections.slice(0, keepFrom);
  const kept = parts.sections.slice(keepFrom);
  if (moved.length === 0) return noop(renderedBytes(keptLines, keptBytes) <= targetBytes);

  const hotContent = renderMemoryFile(parts, kept);
  const hotBytes = Buffer.byteLength(hotContent, "utf8");
  const expectedHotBytes = renderedBytes(keptLines, keptBytes);
  if (hotBytes !== expectedHotBytes) {
    throw new Error(
      `memory:long-term-rollup byte accounting disagreed with the render (${expectedHotBytes} planned, ${hotBytes} rendered)`,
    );
  }

  const archiveBody = [
    ...MEMORY_ARCHIVE_PREAMBLE_LINES,
    ...moved.flatMap((section) => [...section.lines, ""]),
  ].join(parts.newline);
  const archivedContent = archiveBody.endsWith(parts.newline) ? archiveBody : `${archiveBody}${parts.newline}`;

  // Loss proof across BOTH outputs: every moved section must be present in the archive body, and every
  // kept section must survive in the rendered hot file. A section that appears in neither is a bug this
  // planner refuses to ship, so both halves are asserted against the RENDERED bytes rather than against
  // the section arrays the plan was built from — planning a loss and rendering a loss are different
  // failures, and only the render is what gets written.
  assertSectionsRetained(kept, hotContent, parts.newline);
  for (const section of moved) {
    if (!archivedContent.includes(section.lines.join(parts.newline))) {
      throw new Error(`memory:long-term-rollup dropped archived section "${section.heading}"`);
    }
  }

  return {
    content: hotContent,
    archivedContent,
    archivedSections: moved,
    changed: hotContent !== params.content,
    converged: hotBytes <= targetBytes,
    sectionsBefore: parts.sections.length,
    sectionsAfter: kept.length,
    rolledUpSections: moved.length,
    rolledUpBytes: bytesBefore - hotBytes,
    bytesBefore,
    bytesAfter: hotBytes,
  };
}

/** Cold-tier filename for a date, re-exported so maintenance and its tests share one source of truth. */
export { archiveMemoryFileName };

/**
 * Merge moved sections into an existing cold-tier body without duplicating anything.
 *
 * FNXC:MemoryBudget 2026-11-20-10:20 (RUFU-665):
 * A same-day second sweep must append only what has not been archived yet — the hot file may have
 * gained new material between sweeps, and a naive append after a partial failure would write the same
 * author text twice into the same file. Identity is the same key the duplicate collapse uses (heading
 * modulo case/whitespace + body modulo trailing whitespace), so the archive dedupes on exactly the
 * notion of "the same entry" the rest of the module already uses. Existing archive bytes are kept
 * untouched, so an append never rewrites what is already cold.
 */
export function mergeSectionsIntoArchive(params: {
  existing: string | null;
  sectionsToAppend: MemorySection[];
  newline: string;
}): { content: string; appended: number; skippedDuplicates: number } {
  const newline = params.newline;
  const existing = params.existing;
  if (params.sectionsToAppend.length === 0) {
    return { content: existing ?? "", appended: 0, skippedDuplicates: 0 };
  }

  const existingKeys = new Set<string>();
  if (existing) {
    for (const section of parseMemoryFile(existing).sections) {
      existingKeys.add(`${section.normalizedHeading}\u0000${section.normalizedBody}`);
    }
  }

  const toWrite: MemorySection[] = [];
  let skipped = 0;
  const seenThisRun = new Set<string>();
  for (const section of params.sectionsToAppend) {
    const key = `${section.normalizedHeading}\u0000${section.normalizedBody}`;
    if (existingKeys.has(key) || seenThisRun.has(key)) {
      skipped += 1;
      continue;
    }
    seenThisRun.add(key);
    toWrite.push(section);
  }

  if (toWrite.length === 0) return { content: existing ?? "", appended: 0, skippedDuplicates: skipped };

  const body = toWrite.flatMap((section) => [...section.lines, ""]).join(
    existing && existing.length > 0 ? (existing.includes("\r\n") ? "\r\n" : "\n") : newline,
  );
  // A cold file written for the first time gets the preamble in the SOURCE file's newline shape, so a
  // CRLF memory tree never grows an LF-headed archive beside it; an existing cold file keeps its own.
  const freshBase = archiveMemoryPreamble(newline);
  const base = existing && existing.length > 0 ? existing : freshBase;
  const baseNewline = base.includes("\r\n") ? "\r\n" : "\n";
  const joined = base.endsWith(baseNewline) ? `${base}${body}` : `${base}${baseNewline}${body}`;
  return {
    content: joined.endsWith(baseNewline) ? joined : `${joined}${baseNewline}`,
    appended: toWrite.length,
    skippedDuplicates: skipped,
  };
}

/**
 * The moved sections whose exact text is ABSENT from an archive body read back from disk.
 *
 * FNXC:MemoryBudget 2026-11-20-12:40 (RUFU-665):
 * Byte-equality between what was written and what was read back proves the write landed; it cannot prove
 * the move survived, because the merge that produced those bytes is the code that could have decided a
 * section was already cold and skipped it. This predicate asks the question the claim actually needs:
 * is each section's own text in the file? Exported as a pure function so the refusal it controls is
 * testable without staging a partial write against a real filesystem.
 */
export function movedSectionsMissingFromArchive(
  archiveContent: string,
  sections: readonly MemorySection[],
  newline: string,
): MemorySection[] {
  return sections.filter((section) => !archiveContent.includes(section.lines.join(newline)));
}

/** One long-term memory file the maintenance sweep may measure and reorganize. */
export type LongTermMemoryTarget = {
  scope: LongTermMemoryScope;
  /** Set for `agent` scope; used for audit identity. */
  agentId?: string;
  path: string;
};

/**
 * Discover long-term memory files.
 *
 * FNXC:MemoryBudget 2026-09-29-23:56:
 * RUFU-279 — discovery is a depth-1 filesystem scan rather than an `AgentStore` query on purpose. The
 * durable agents' `MEMORY.md` files live in `.fusion/agent-memory/<agentId>/`, and consolidating a file
 * whose agent was later deleted is harmless because this sweep never deletes anything; a store query
 * would add a DB round-trip to a startup step and would silently skip the residue of deleted agents,
 * which is exactly the content still crowding context. A failed listing means "no agent memory", which
 * is also the honest reading of a missing directory.
 *
 * FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665):
 * Discovery is restricted to `MEMORY.md` by construction and must stay that way. Cold-tier files
 * (`ARCHIVE-YYYY-MM-DD.md`) live in these SAME directories, so a discovery rule that listed "every `.md`
 * in here" would make the archive a maintenance target, and the convergence loop would relocate the
 * unbounded-growth ceiling onto the archive file while calling it a fix. The archive is append-only and
 * never re-planned; the maintenance suite pins that an `ARCHIVE-*.md` is never treated as a target.
 */
export function discoverLongTermMemoryTargets(rootDir: string): LongTermMemoryTarget[] {
  const targets: LongTermMemoryTarget[] = [];
  const projectPath = memoryLongTermPath(rootDir);
  if (existsSync(projectPath)) targets.push({ scope: "project", path: projectPath });

  const agentRoot = join(rootDir, ".fusion", "agent-memory");
  let entries: string[] = [];
  try {
    entries = readdirSync(agentRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    const candidate = join(agentRoot, entry, "MEMORY.md");
    if (existsSync(candidate)) targets.push({ scope: "agent", agentId: entry, path: candidate });
  }
  return targets;
}

/*
 * FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
 * `disk-space` joined the failure stages: a backup refusal whose cause is the HOST's disk (the capacity
 * module's typed refusal, ENOSPC, or EDQUOT) is a different operator question from a generic backup
 * failure, and this enum is the only durable surface where that distinction lives. The set is declared
 * as a const array so it is enumerable at runtime (the stage-enum closure test), not just compile-time.
 */
export const LONG_TERM_MEMORY_FAILURE_STAGES = [
  "read",
  "too-large",
  "backup",
  "disk-space",
  "backup-scope",
  "concurrent-write",
  "write",
  "verify",
] as const;

/** Fixed-enum failure stage for `memory:long-term-consolidation-failed`. */
export type LongTermMemoryFailureStage = (typeof LONG_TERM_MEMORY_FAILURE_STAGES)[number];

/** Receipt shape consumed from `MemoryBackupManager.createBackup()` — only its scope matters here. */
export type LongTermMemoryBackupReceipt = { scope?: string };

/** Sink for run-audit rows; the caller passes `emitBoundedRunAudit` so telemetry can never fail the sweep. */
export type LongTermMemoryAuditEmit = (
  eventType: string,
  payload: { target: string; metadata: Record<string, unknown> },
) => Promise<void> | void;

export type LongTermMemoryMaintenanceOptions = {
  rootDir: string;
  /** Audit sink, invoked through the bounded seam by the caller. */
  audit: LongTermMemoryAuditEmit;
  /** Backup factory covering the memory tree; defaults to the configured `MemoryBackupManager`. */
  createBackup?: () => Promise<LongTermMemoryBackupReceipt>;
  /**
   * FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665):
   * What the roll-up aims the hot file under. Defaults to `MEMORY_LONG_TERM_HOT_TARGET_BYTES` when the
   * caller keeps the shipped budget, and to 75 % of the injected budget otherwise, so a test (or a
   * future caller) that narrows `budgetBytes` gets a proportionally narrowed target instead of a
   * target above its own budget, which would silently plan no roll-up at all.
   */
  hotTargetBytes?: number;
  /*
   * FNXC:MemorySnapshotRetention 2026-11-05-10:28 (RUFU-441):
   * RUFU-279 made this path a snapshot producer but left its only eviction routine
   * (`MemoryBackupManager.cleanupOldBackups`) reachable only from `runMemoryBackupCommand`, so on a
   * default project — where `memoryBackupEnabled: false` means the scheduled backup is never even
   * created — every snapshot this sweep took survived forever. A snapshot producer owns its eviction,
   * so the seam carries the cleanup companion next to the create it bounds. RUFU-1301 widened when it is
   * entered — every sweep now enforces retention, not only a sweep whose snapshot succeeded, because a
   * project that stopped rewriting had stopped reclaiming and froze at 31 snapshots against a retention of
   * 14 — and it is unchanged here: an injected `createBackup` with NO companion still performs no eviction,
   * because the injection then owns both halves, which is why every pre-existing single-field injection
   * stays valid. It runs best-effort: a rejection here cannot reject a maintenance pass that already did
   * its work.
   */
  cleanupOldBackups?: () => Promise<number>;
  /** Settings used to resolve the operator's backup dir/retention/scope. */
  settings?: Partial<ProjectSettings>;
  budgetBytes?: number;
  maxBytes?: number;
  /** Minimum interval between identical over-budget findings. */
  cooldownMs?: number;
  now?: () => number;
  /** Signature → last emitted timestamp; owned by the caller so the rate limit survives across sweeps. */
  overBudgetAuditState?: Map<string, number>;
  targets?: LongTermMemoryTarget[];
  log?: { debug?: (msg: string) => void; warn?: (msg: string) => void };
};

/** Per-sweep summary, returned for the caller's log line and tests. */
export type LongTermMemoryMaintenanceResult = {
  scanned: number;
  withinBudget: number;
  overBudget: number;
  findingsEmitted: number;
  suppressedFindings: number;
  duplicateSectionsCollapsed: number;
  conflictsRetained: number;
  /** Whole sections that actually moved into a cold tier in THIS sweep (planned-but-refused moves are not counted). */
  rolledUpSections: number;
  /** Bytes that actually left the hot files into cold tiers in this sweep. */
  rolledUpBytes: number;
  rewritten: number;
  skippedTooLarge: number;
  failures: number;
  /*
   * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
   * Targets this pass retired through the bounded streaming path (files above the cost bound). The
   * whole-file path never sets it. Caller-logable counts only; like `snapshotsPruned` they carry no
   * run-audit key of their own - the per-target rows already name the mode via `retirementMode`.
   */
  streamedTargets: number;
  /**
   * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
   * Bytes every file this pass rewrote still sits above the hot target after the rewrite, summed. It is
   * the "is the sweep converging, and how much work is left?" number for the engine-log summary line:
   * a multi-pass streamed file reports its remaining distance here until a pass lands it under target.
   */
  bytesToHotTarget: number;
  /**
   * Snapshot trees this sweep removed (over-retention snapshots plus abandoned staging trees). Added by
   * RUFU-1301 because retention that reports nothing is indistinguishable from retention that never ran.
   * It carries no run-audit key: the `memory:*` metadata set is a locked closed set and this is a disk
   * count a caller can log, not a finding an operator must be routed for.
   */
  snapshotsPruned: number;
  /**
   * Files this pass proved it cannot bring under budget (`collapseCanConverge: false` beside
   * `retirementCanConverge: false`). RUFU-965 added this: the audit row already carried the pair, but no
   * board surface reads run-audit, so the verdict needed a caller that can reach an operator.
   */
  nonConvergentFindings: LongTermMemoryNonConvergentFinding[];
  /**
   * FNXC:MemoryBackupShape 2026-12-12-06:05 (RUFU-1162, AC9):
   * Files the production write predicate refuses to accept even the smallest append into, while this
   * pass neither rewrote nor already announced them as non-convergent. Routed through the existing
   * one-shot Mailbox seam (a union member of `LongTermMemoryNoticeFinding`); it carries NO run-audit key:
   * the `memory:*` metadata sets are locked closed sets and this is a caller-routed finding, not an event.
   */
  writeCeilingFindings: LongTermMemoryWriteCeilingFinding[];
  /**
   * FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
   * Whether this pass created a snapshot. On the real-manager path a snapshot is TARGETED (only the
   * files this pass rewrites) and is not created at all when an existing snapshot already holds every
   * planned rewrite byte-identically (`skipped-already-covered` at the engine level); the injected
   * `createBackup` seam never sets this field because the injection owns the snapshot half.
   */
  createdSnapshot: boolean;
  /** Snapshot-relative paths an existing snapshot already held byte-identically before this pass wrote. */
  snapshotCoveredFiles: string[];
  /**
   * AC7 census: memory copies found outside the retention inventory. Populated only when the hourly
   * retention sweep ran (the no-pending arm, real-manager path); otherwise empty. The census reports,
   * it never deletes.
   */
  unmanagedMemoryCopies: UnmanagedMemoryCopyFinding[];
};

/** Default cooldown between identical over-budget findings: 6 hours. */
export const LONG_TERM_MEMORY_OVER_BUDGET_AUDIT_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/**
 * Rate-limit key for an over-budget finding.
 *
 * FNXC:MemoryBudget 2026-09-29-23:56:
 * RUFU-279 — a breach that never self-heals must not write a run-audit row every maintenance batch, but
 * a flat per-file dedupe would also swallow a file that keeps growing. The signature buckets bytes by
 * whole budget multiples and entries by 16s, so steady state emits one row per cooldown while genuine
 * growth (or a newly discovered conflict or duplicate) emits immediately.
 */
export function longTermMemoryOverBudgetSignature(params: {
  scope: LongTermMemoryScope;
  agentId?: string;
  bytes: number;
  entryCount: number;
  budgetBytes: number;
  duplicatesFound: boolean;
  conflictsFound: boolean;
  tooLarge: boolean;
}): string {
  /*
   * FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665):
   * The shape is deliberately unchanged by the roll-up. The two convergence-possibility booleans
   * (`collapseCanConverge`, `retirementCanConverge`) are per-row facts, not rate-limit identity: a
   * file's size and entry count already re-announce it when either bucket moves, and folding a boolean
   * that flips mid-episode into the key would let one file spend two cooldown windows per flip.
   */
  const budgetMultiples = Math.floor(params.bytes / Math.max(1, params.budgetBytes));
  return [
    params.scope,
    params.agentId ?? "-",
    `b${budgetMultiples}`,
    `e${Math.floor(params.entryCount / 16)}`,
    params.duplicatesFound ? "dup" : "nodup",
    params.conflictsFound ? "conf" : "noconf",
    params.tooLarge ? "toolarge" : "parseable",
  ].join(":");
}

/** Which scopes one backup receipt actually covers (`MemoryBackupScope` = "project" | "agents" | "all"). */
function backupCoversScope(receipt: LongTermMemoryBackupReceipt, scope: LongTermMemoryScope): boolean {
  if (receipt.scope === undefined || receipt.scope === "all") return true;
  if (receipt.scope === "project") return scope === "project";
  if (receipt.scope === "agents") return scope === "agent";
  return false;
}

/*
 * FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
 * The snapshot-relative path of a target's MEMORY.md under the backup root, mirroring the layout
 * `MemoryBackupManager.collectSources` writes (`project/` and `agents/<id>/`). The coverage probe and
 * the targeted create must address the same file, so the mapping lives in one place. Exported for the
 * stage/census tests that assert the addressed path without staging a real snapshot.
 */
export function snapshotRelPathForTarget(target: LongTermMemoryTarget): string {
  return target.scope === "agent" && target.agentId
    ? join("agents", target.agentId, "MEMORY.md")
    : join("project", "MEMORY.md");
}

/*
 * FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
 * Whether a backup failure's cause is the HOST's disk rather than the backup code. Three shapes, one
 * answer: the capacity module's typed refusal (matched through the realm-safe `isMemoryBackupCapacityRefusal`,
 * so an instanceof miss across a bundle boundary still classifies), ENOSPC, and EDQUOT. Everything else
 * stays the generic "backup" stage: a refusal whose cause is not the disk must not be labelled as one.
 */
export function isDiskSpaceFailure(error: unknown): boolean {
  if (isMemoryBackupCapacityRefusal(error)) return true;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOSPC" || code === "EDQUOT";
}

function auditTargetFor(target: LongTermMemoryTarget): string {
  return target.scope === "agent" ? `agent:${target.agentId ?? "?"}` : "project";
}

function identityOf(target: LongTermMemoryTarget): Record<string, unknown> {
  return { scope: target.scope, ...(target.agentId ? { agentId: target.agentId } : {}) };
}

/*
FNXC:MemoryBudget 2026-11-23 (RUFU-965):
RUFU-665 made this pass report `collapseCanConverge` / `retirementCanConverge` and wired the both-false
verdict into exactly one consumer: the `memory:long-term-over-budget` run-audit row. No board surface
reads run-audit, so a file the automation provably cannot fix recorded its own un-fixability forever
with nobody told (measured on this checkout: three files, 19 MB / 581 % of budget, 172 KB in ONE
`## ` section, 429 KB with ZERO sections). These findings are the handoff to a caller that CAN reach a
human. Nothing is re-derived here: it is the same pair, collected once per finding.
*/
/**
 * One file the pass proved it cannot bring under budget.
 *
 * Carries ids, counts, and one flag — never a heading, an entry body, or error text, because this family's
 * audit contract forbids quoting author content into a report, and a list that grew a content field would
 * invite the notice to do exactly that. The `path` is the one address a caller needs to say which file to
 * act on, and it stays out of run-audit metadata (see `identityOf`, which never emits one).
 */
export type LongTermMemoryNonConvergentFinding = {
  /** Which budget the file failed: the project file, or one durable agent's own file. */
  scope: LongTermMemoryScope;
  /** Set for `agent` scope; absent for the project-scope file. */
  agentId?: string;
  /** The budgeted file an operator must act on. */
  path: string;
  /** Measured bytes of that file. */
  bytes: number;
  /** The budget it failed, so a caller never re-derives a multiple from a different constant. */
  budgetBytes: number;
  /** Measured `## ` section count from the bounded scan; 0 means the file genuinely has no sections. */
  entryCount: number;
  /*
   * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
   * The old claim was "above the cost bound and cannot even be opened". The bound now selects the work
   * path, so `tooLarge` is a MEASURED claim: the bounded scan opened the file and proved no whole
   * section can be retired inside the per-pass bound. The row that announced it carries the
   * measurement (`entryCount`, `oldestSectionBytes`) so the claim stays arithmetically checkable.
   */
  tooLarge: boolean;
};

/*
FNXC:MemoryBackupShape 2026-12-12-06:05 (RUFU-1162, AC9):
A named route for the 48 KiB write ceiling. The ceiling (RUFU-965) currently ends in an operator-visible
sentence only when the file is ALSO non-convergent, so a durable file that is unwritable for appends but
still convergent reported nothing while its appends silently landed in the dated daily layer the wake
prompt never injects. This finding is that missing report. The condition is DERIVED from
`evaluateLongTermMemoryWrite()` — the one predicate `fn_memory_append` refuses on — never a restated
`bytes >= ceiling` that could drift from the refusal it describes.
*/
export type LongTermMemoryWriteCeilingFinding = {
  /** Discriminator: the notice union keys on this, and the run-audit family stays untouched. */
  kind: "write-ceiling";
  scope: LongTermMemoryScope;
  agentId?: string;
  path: string;
  /** Measured bytes of the durable file at read time (one `stat`, never a parse). */
  bytes: number;
  /** The working budget the pass measured against, so the notice never re-derives it. */
  budgetBytes: number;
  /** The write ceiling the predicate refused against. */
  ceilingBytes: number;
  /** `ceilingBytes - bytes`; may be negative when the file already sits past the ceiling. */
  headroomBytes: number;
  /** Always the file-size refusal: this finding exists only for that condition. */
  refusal: "file-over-ceiling";
};

/*
FNXC:MemoryBackupShape 2026-12-12-06:05 (RUFU-1162, AC9):
The probe is the SMALLEST append the write wrapper can express (one content byte), evaluated through the
production predicate. A refusal here means ANY non-empty note refuses: the durable layer is unwritable,
not merely close. Passing the pass's own `budgetBytes` keeps the verdict identical to what
`fn_memory_append` would decide for the same file under the same budget.
*/
export const WRITE_CEILING_PROBE_INCOMING_BYTES = 1;

type PendingRewrite = {
  target: LongTermMemoryTarget;
  /** Exact bytes the plan was built from, for the pre-write change check. */
  original: string;
  planned: LongTermMemoryConsolidationPlan;
  /** Byte-quota roll-up plan, or `null` when the collapse alone was enough (or nothing moved). */
  rollup: LongTermMemoryRollupPlan | null;
  /** Final hot-file bytes: the roll-up's kept tail when sections moved, otherwise the collapsed content. */
  finalContent: string;
  /** Newline shape of the source file, reused so the cold tier matches its hot sibling. */
  newline: string;
  /** Cold-tier path the moved sections go to (`null` when nothing moves). */
  archivePath: string | null;
  bytesBefore: number;
  entryCountBefore: number;
};

/*
 * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
 * A pending streamed retirement. Unlike `PendingRewrite` it holds NO file content: the scan's
 * cross-checked length and SHA-256 digest are the bounded analog of `original`, and the region bytes
 * are read at apply time (at most the per-pass bound's worth). The archive path is named here through
 * core's single filename authority, exactly as the whole-file path names it, under the pass clock.
 */
type PendingStreamedRewrite = {
  target: LongTermMemoryTarget;
  scan: StreamedRetirementScan;
  bytesBefore: number;
  entryCountBefore: number;
  archivePath: string;
};

/*
 * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
 * Failure-row metadata for a pending item of either kind. A streamed item reports no collapse counts:
 * they were never measured, and a zero there would read as "no duplicates found" rather than "not
 * evaluated". The mode key says which path the row is about.
 */
function pendingFailureMetadata(
  item: PendingRewrite | PendingStreamedRewrite,
  stage: LongTermMemoryFailureStage,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const base: Record<string, unknown> = { ...identityOf(item.target), stage, bytes: item.bytesBefore };
  if ("scan" in item) return { ...base, retirementMode: "streamed", ...extra };
  return {
    ...base,
    duplicateSectionsCollapsed: item.planned.duplicateSectionsCollapsed,
    conflictsRetained: item.planned.conflictsRetained,
    ...extra,
  };
}

/**
 * Measure every long-term memory file, report breaches, and collapse exact duplicates behind a backup.
 *
 * FNXC:MemoryBudget 2026-09-29-23:56:
 * RUFU-279 — this is the default-on maintenance path the defect was missing: it runs from engine
 * startup recovery and every maintenance batch, independent of the opt-in `Memory Keeper` runtime
 * switch, and it is the only code in the repo that rewrites a long-term memory file.
 *
 * Ordering is load-bearing: read → plan → (nothing to collapse: report only) → ONE backup of the whole
 * memory tree → evict that directory back to `memoryBackupRetention` → re-verify each file still holds
 * the bytes the plan was built from → write → read back.
 * One backup per sweep covers every target because `MemoryBackupManager` archives `.fusion/memory` and
 * `.fusion/agent-memory` together, which avoids burning retention slots per file; the eviction that
 * RUFU-441 wired in is scoped the same way, one entry per sweep rather than one per rewritten target, so
 * the pass cannot grow the directory it just paid for. The re-verify closes
 * the window in which an append landing after the plan would otherwise be overwritten. If an operator
 * narrowed `memoryBackupScope`, an uncovered target is reported as a `backup-scope` failure and left
 * untouched rather than written without its backup.
 */
/*
FNXC:MemorySnapshotRetention 2026-12-01-13:48 (RUFU-1301):
How often a sweep that produced NO snapshot may still walk the snapshot directory. The floor exists
because the maintenance tick is short (`maintenanceIntervalMs`, shipped default 300 000 = 5 min ⇒ 288
passes/day) and the sweep is a `readdir` plus a `stat` per snapshot rather than a cheap read. Only the
no-snapshot arm consults it: a pass that actually grew the directory evicts in that pass, which is the
property RUFU-441 was landed to guarantee. State is process-volatile and keyed by project root (the same
bounded-key shape as the other once-per-window registries here), so a restart costs one extra walk.
*/
export const MEMORY_SNAPSHOT_RETENTION_FLOOR_MS = 60 * 60_000;
const snapshotRetentionLastRunAt = new Map<string, number>();

/** True (and claims the slot) when this root has not had a no-snapshot retention sweep this floor. */
function snapshotRetentionDue(rootDir: string, nowMs: number): boolean {
  const prior = snapshotRetentionLastRunAt.get(rootDir);
  if (prior !== undefined && nowMs - prior < MEMORY_SNAPSHOT_RETENTION_FLOOR_MS) return false;
  snapshotRetentionLastRunAt.set(rootDir, nowMs);
  return true;
}

/**
 * Test seam: forgets the floor state so a test can observe both the due and the not-due arm without
 * advancing a clock by an hour.
 */
export function resetSnapshotRetentionFloorForTests(): void {
  snapshotRetentionLastRunAt.clear();
}

export async function runLongTermMemoryMaintenance(
  options: LongTermMemoryMaintenanceOptions,
): Promise<LongTermMemoryMaintenanceResult> {
  const budgetBytes = options.budgetBytes ?? MEMORY_LONG_TERM_BYTE_BUDGET;
  const maxBytes = options.maxBytes ?? MEMORY_LONG_TERM_MAINTENANCE_MAX_BYTES;
  const hotTargetBytes = options.hotTargetBytes ?? (
    options.budgetBytes === undefined ? MEMORY_LONG_TERM_HOT_TARGET_BYTES : Math.floor(budgetBytes * 0.75)
  );
  const now = options.now ?? Date.now;
  const state = options.overBudgetAuditState ?? new Map<string, number>();
  const cooldownMs = options.cooldownMs ?? LONG_TERM_MEMORY_OVER_BUDGET_AUDIT_COOLDOWN_MS;
  const targets = options.targets ?? discoverLongTermMemoryTargets(options.rootDir);

  /*
  FNXC:MemorySnapshotRetention 2026-12-01-13:48 (RUFU-1301):
  The snapshot producer owns its eviction on EVERY sweep, not only on a sweep that happened to write.
  RUFU-441 paired eviction with a successful snapshot, which is right about the pass that grows the
  directory and silent about the pass that does not: a project whose long-term files sit within budget
  returned before the eviction below and so stopped reclaiming anything at exactly the moment it stopped
  rewriting. Measured on one production project: **31 snapshots against `memoryBackupRetention: 14`**,
  whose oldest survivor was dated the day its eviction last ran, with 0.50 GB of abandoned staging trees
  beside it on a filesystem reporting 119 GB free. Retention that exists only while writes happen is not a
  bound.

  RUFU-441's two properties are kept, with one widening named where it happens:
  - an injected `createBackup` with NO companion still evicts nothing — the injection owns both halves —
    and a real manager is never *called* behind an injected seam (it is constructed, which does no I/O);
  - the sweep stays best-effort: a rejecting seam neither rejects this pass nor changes its audit outcome.
  */
  const snapshotManager = createMemoryBackupManager(join(options.rootDir, ".fusion"), withEvictableRetention(options.settings));
  const retentionSeam: (() => Promise<number>) | null = options.createBackup
    ? (options.cleanupOldBackups ?? null)
    : () => snapshotManager.cleanupOldBackups();

  async function runSnapshotRetention(): Promise<void> {
    if (!retentionSeam) return;
    try {
      const removed = await retentionSeam();
      result.snapshotsPruned += removed;
      if (removed > 0) {
        options.log?.debug?.(`long-term memory snapshot retention: removed ${removed} snapshot(s).`);
      }
    } catch (error) {
      options.log?.warn?.(`long-term memory snapshot retention sweep failed: ${describe(error)}`);
    }
  }

  const result: LongTermMemoryMaintenanceResult = {
    scanned: 0,
    withinBudget: 0,
    overBudget: 0,
    findingsEmitted: 0,
    suppressedFindings: 0,
    duplicateSectionsCollapsed: 0,
    conflictsRetained: 0,
    rolledUpSections: 0,
    rolledUpBytes: 0,
    rewritten: 0,
    skippedTooLarge: 0,
    failures: 0,
    streamedTargets: 0,
    bytesToHotTarget: 0,
    snapshotsPruned: 0,
    nonConvergentFindings: [],
    writeCeilingFindings: [],
    createdSnapshot: false,
    snapshotCoveredFiles: [],
    unmanagedMemoryCopies: [],
  };

  async function emitFinding(input: {
    target: LongTermMemoryTarget;
    bytes: number;
    entryCount: number;
    duplicatesFound: boolean;
    conflictsFound: boolean;
    tooLarge: boolean;
    /*
     * FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665):
     * Two booleans the operator needs to route the finding, carried on the row rather than inferred
     * from the file. "Over budget" alone conflates two different jobs: a file whose breach is a pile of
     * re-appended restatements is fixed by collapsing duplicates, while the measured production file
     * (every section distinct) is not, and maintenance has to say which lever exists before an author
     * goes looking for one. `retirementCanConverge` false beside `collapseCanConverge` false is the
     * only honest "this one needs a human decision" signal.
     *
     * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
     * The old sentence "`tooLarge` is reported as both false because an un-parsed file proves nothing
     * about either remedy" described the eligibility skip this card removed. `tooLarge` is now a
     * MEASURED claim: the bounded scan opened the file, counted its sections, and proved no whole
     * section can be retired inside the per-pass bound. Both-false beside it therefore means the
     * remedies were evaluated and neither can converge - never "the sweep never looked".
     */
    collapseCanConverge: boolean;
    retirementCanConverge: boolean;
    /*
     * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
     * Which path produced this row, and whether the duplicate collapse was actually MEASURED for it.
     * A streamed pass does not evaluate a collapse - the identity needs the normalized body of every
     * section and must not be forked into the scanner - so on a `streamed` row `duplicatesFound`,
     * `conflictsFound` and `collapseCanConverge` mean "not measured", which `collapseEvaluated: false`
     * makes unmistakable instead of letting a false read as a verdict. `retirementCanConverge` stays a
     * REAL measurement on both paths: a legal whole-section split exists, or it provably does not.
     * Neither key may enter `longTermMemoryOverBudgetSignature` (RUFU-665's note: per-row booleans are
     * not rate-limit identity), so the first pass after this lands legitimately writes one fresh row
     * per affected file - the pre-change rows bucketed `toolarge` and `e0` for files this pass now reads.
     */
    retirementMode: "whole-file" | "streamed";
    collapseEvaluated: boolean;
    /*
     * FNXC:MemoryRenderTruth 2026-12-17-23:20 (RUFU-822):
     * Lazy render-truth metadata for the over-budget row: ids/counts/fixed enums only, computed
     * AFTER the signature/cooldown gate below has decided the row will be emitted, so the existing
     * six-hour bound also bounds the cost of the measurement. A throwing measurement emits NO render
     * keys (absent means "not measured", never "nothing dropped") and never fails the finding: the
     * audit row's disk facts stand on their own.
     */
    renderTruth?: () => Promise<Record<string, number | string>> | Record<string, number | string>;
  }): Promise<void> {
    /*
     * FNXC:MemoryBudget 2026-11-23 (RUFU-965):
     * Collected BEFORE the cooldown early-return below, and deliberately not after it. A file that has been
     * stuck for weeks is exactly the file whose audit row is in cooldown, so a list collected on the other
     * side of that return would be empty for precisely the population the operator is needed for. The two
     * rate limiters stay independent: the row keeps its own signature-keyed cooldown (which RUFU-665's note
     * says must not absorb these booleans) and the notice owns its own window.
     */
    if (!input.collapseCanConverge && !input.retirementCanConverge) {
      result.nonConvergentFindings.push({
        scope: input.target.scope,
        ...(input.target.agentId ? { agentId: input.target.agentId } : {}),
        path: input.target.path,
        bytes: input.bytes,
        budgetBytes,
        entryCount: input.entryCount,
        tooLarge: input.tooLarge,
      });
    }
    const signature = longTermMemoryOverBudgetSignature({
      scope: input.target.scope,
      agentId: input.target.agentId,
      bytes: input.bytes,
      entryCount: input.entryCount,
      budgetBytes,
      duplicatesFound: input.duplicatesFound,
      conflictsFound: input.conflictsFound,
      tooLarge: input.tooLarge,
    });
    const lastEmitted = state.get(signature);
    if (lastEmitted !== undefined && now() - lastEmitted < cooldownMs) {
      result.suppressedFindings += 1;
      return;
    }
    state.set(signature, now());
    result.findingsEmitted += 1;
    /*
    FNXC:MemoryRenderTruth 2026-12-17-23:20 (RUFU-822):
    The render truth is computed here - past the cooldown early-return - so a suppressed finding
    pays no measurement cost, and a measurement failure degrades to the pre-RUFU-822 key set
    instead of losing the finding. The row and the agent-visible notice then quote the same
    numbers by construction: both read the same pure functions over the same disk bytes.
    */
    let renderKeys: Record<string, number | string> = {};
    if (input.renderTruth) {
      try {
        renderKeys = await input.renderTruth();
      } catch (error) {
        options.log?.warn?.(`long-term memory render-truth measurement failed for ${input.target.path}: ${describe(error)}`);
        renderKeys = {};
      }
    }
    await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.overBudget, {
      target: auditTargetFor(input.target),
      metadata: {
        ...identityOf(input.target),
        bytes: input.bytes,
        budgetBytes,
        overByBytes: Math.max(0, input.bytes - budgetBytes),
        entryCount: input.entryCount,
        duplicatesFound: input.duplicatesFound,
        conflictsFound: input.conflictsFound,
        tooLarge: input.tooLarge,
        collapseCanConverge: input.collapseCanConverge,
        retirementCanConverge: input.retirementCanConverge,
        retirementMode: input.retirementMode,
        collapseEvaluated: input.collapseEvaluated,
        ...renderKeys,
      },
    });
  }

  /*
  FNXC:MemoryRenderTruth 2026-12-17-23:20 (RUFU-822):
  The per-target render truth, computed from the DISK bytes this pass read (never from a
  prompt-rendered memory: a silent injection must never become the consolidator's only view of the
  file - if a future revision derives this input from a render path, that render must carry the same
  self-announcing loss notice as the agent-visible render). Two honest surfaces, one per scope:

  - agent rows (`renderSurface: "agent-inline"`, counts in CHARACTERS): the relocated order-aware
    clamp applied to that file, plus - guarded by target identity - the combined-index block in
    BYTES measured through the SAME fit `buildMemoryIndex` ships. The combined render is NOT
    per-file: it clamps the joined agent+project block against one budget, so its counts live on
    each consuming agent's row only when the fit reproduces THIS target's file. If the agentId
    sanitizes to a path other than the target being measured, the combined keys are omitted: a row
    never reports counts for a render it did not reproduce.
  - project rows (`renderSurface: "project-section-index"`, counts in BYTES): the single-section
    fit at the named floor budget, plus `combinedIndexOwnership: "agent-rows"` and NO combined
    keys - the joined 800-byte index for a shared project file is a per-consuming-agent render, so
    its counts live on each consuming agent's row, never on the project row.

  The streamed and too-large arms carry NO render keys: those files were never parsed into render
  truth, and an absent count means "not measured" (docs/run-audit.md).
  */
  function computeRenderTruth(target: LongTermMemoryTarget, content: string): () => Promise<Record<string, number | string>> {
    return async () => {
      if (target.scope === "agent") {
        const clamp = clampMemoryKeepingNewest(content.trim(), MAX_MEMORY_LENGTH);
        const keys: Record<string, number | string> = {
          renderSurface: "agent-inline",
          clampBudgetChars: MAX_MEMORY_LENGTH,
          injectedChars: clamp.totalChars - clamp.omittedChars,
          totalChars: clamp.totalChars,
          omittedChars: clamp.omittedChars,
          totalSections: clamp.totalSections,
          omittedSections: clamp.omittedSections,
        };
        if (target.agentId) {
          // Identity guard: the combined render reads .fusion/agent-memory/<sanitized>/MEMORY.md.
          // Only when that path IS this target may the row carry the combined block.
          const rendersThisTarget =
            join(options.rootDir, ".fusion", "agent-memory", sanitizeAgentMemoryId(target.agentId), "MEMORY.md") === target.path;
          if (rendersThisTarget) {
            const combined = await fitMemoryIndexFromRoot({ rootDir: options.rootDir, agentId: target.agentId });
            const totalHeadings = combined.sections.reduce((sum, section) => sum + section.totalHeadings, 0);
            const keptHeadings = combined.sections.reduce((sum, section) => sum + section.keptHeadings, 0);
            keys.combinedIndexBudgetBytes = combined.budgetBytes;
            keys.combinedIndexTotalHeadings = totalHeadings;
            keys.combinedIndexKeptHeadings = keptHeadings;
            keys.combinedIndexOmittedHeadings = totalHeadings - keptHeadings;
            keys.combinedIndexDroppedSectionCount = combined.droppedSectionCount;
          }
        }
        return keys;
      }
      const fit = fitMemoryHeadingIndex({
        sectionHeader: "## Project Memory Index (use fn_memory_search / fn_memory_get to read)",
        displayPath: ".fusion/memory/MEMORY.md",
        content: content.trim(),
        maxBytes: PROJECT_MEMORY_INDEX_BUDGET_BYTES,
      });
      const section = fit.sections[0];
      return {
        renderSurface: "project-section-index",
        sectionIndexBudgetBytes: fit.budgetBytes,
        totalHeadings: section?.totalHeadings ?? 0,
        omittedHeadings: section?.omittedHeadings ?? 0,
        combinedIndexOwnership: "agent-rows",
      };
    };
  }

  const pending: PendingRewrite[] = [];
  /*
   * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
   * Streamed pending slots share the pass's ONE backup and ONE eviction with the whole-file slots, and
   * share `backupCoversScope` on the injected seam: an uncovered streamed target is refused with
   * `backup-scope` and creates no cold tier, exactly as an uncovered whole-file target is.
   */
  const streamedPending: PendingStreamedRewrite[] = [];
  const writeCeilingCandidates: Array<{
    target: LongTermMemoryTarget;
    bytes: number;
    decision: LongTermMemoryWriteDecision;
  }> = [];

  for (const target of targets) {
    result.scanned += 1;
    try {
      const size = await stat(target.path).then((st) => st.size).catch(() => -1);
      if (size < 0) continue; // vanished between discovery and stat

      /*
      FNXC:MemoryBackupShape 2026-12-12-06:05 (RUFU-1162, AC9):
      The write-ceiling probe runs for EVERY target this pass can read, before any plan decision: the
      condition it reports (unwritable for appends) is independent of whether this pass rewrites the
      file. Candidates whose condition this pass resolves (they are pending, so the rewrite lands the
      file back under the ceiling) or already announces (a non-convergent finding exists for the path)
      are filtered out below, so the standing finding is exactly the silent case AC9 exists for.
      */
      const ceilingDecision = evaluateLongTermMemoryWrite({
        currentBytes: size,
        incomingBytes: WRITE_CEILING_PROBE_INCOMING_BYTES,
        budgetBytes,
      });
      if (!ceilingDecision.accepted && ceilingDecision.refusal === "file-over-ceiling") {
        writeCeilingCandidates.push({ target, bytes: size, decision: ceilingDecision });
      }

      if (size > maxBytes) {
        /*
         * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
         * The cost bound selects the WORK path, not eligibility. Above it the bounded streaming scan
         * runs: memory independent of file size, at most the bound's worth of bytes retired per pass,
         * continuation across passes until the file descends under it. The narrowed `too-large` row is
         * emitted ONLY when the scan proves no whole section can be retired inside the bound, and
         * carries the measurement (entry count, oldest section bytes) that makes the claim
         * arithmetically checkable from the row itself.
         */
        const scan = await scanLongTermMemoryFile({
          path: target.path,
          hotTargetBytes,
          maxBytes,
        });
        if (scan.plan.noWorkReason === null && scan.plan.retireBytes > 0) {
          result.overBudget += 1;
          result.streamedTargets += 1;
          await emitFinding({
            target,
            bytes: size,
            entryCount: scan.entryCount,
            duplicatesFound: false,
            conflictsFound: false,
            tooLarge: false,
            // Not measured: the streamed path does not evaluate a collapse (see emitFinding's note).
            collapseCanConverge: false,
            // A REAL measurement: the scan proved a legal whole-section split exists.
            retirementCanConverge: true,
            retirementMode: "streamed",
            collapseEvaluated: false,
          });
          streamedPending.push({
            target,
            scan,
            bytesBefore: size,
            entryCountBefore: scan.entryCount,
            archivePath: join(dirname(target.path), archiveMemoryFileName(new Date(now()))),
          });
        } else if (scan.plan.noWorkReason === "within-target") {
          // Unreachable under the shipped constants (hot target < budget < bound) and only reachable
          // through an injected hot target above the bound: report the breach honestly, skip no
          // parse, and refuse nothing - there is no work because the file is already within target.
          result.overBudget += 1;
          await emitFinding({
            target,
            bytes: size,
            entryCount: scan.entryCount,
            duplicatesFound: false,
            conflictsFound: false,
            tooLarge: false,
            collapseCanConverge: false,
            retirementCanConverge: false,
            retirementMode: "streamed",
            collapseEvaluated: false,
          });
        } else {
          // Measured no-work: the narrowed `too-large` claim with the measurement that proves it, so
          // a reader can re-derive the refusal from the row instead of trusting a stage name.
          result.overBudget += 1;
          result.skippedTooLarge += 1;
          await emitFinding({
            target,
            bytes: size,
            entryCount: scan.entryCount,
            duplicatesFound: false,
            conflictsFound: false,
            tooLarge: true,
            collapseCanConverge: false,
            retirementCanConverge: false,
            retirementMode: "streamed",
            collapseEvaluated: false,
          });
          await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.failed, {
            target: auditTargetFor(target),
            metadata: {
              ...identityOf(target),
              stage: "too-large",
              bytes: size,
              maxBytes,
              entryCount: scan.entryCount,
              oldestSectionBytes: scan.oldestSectionBytes,
              retirementMode: "streamed",
            },
          });
        }
        continue;
      }

      const content = await readFile(target.path, "utf8");
      const bytes = Buffer.byteLength(content, "utf8");
      const planned = consolidateLongTermMemoryContent(content);

      if (bytes <= budgetBytes) {
        // Within budget: leave the file byte-identical. Consolidating a file that does not need it would
        // burn backup retention (one snapshot per sweep, each taking a retention slot) and churn a file no
        // reader is hurting on.
        result.withinBudget += 1;
        continue;
      }

      /*
       * FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665):
       * Collapse first, then plan a byte-quota roll-up over the COLLAPSED bytes, in that order and for
       * one reason: collapsing exact duplicates removes text that is provably redundant, while retiring
       * a section moves text that might still be wanted. Doing it the other way round would push a
       * duplicate pair into the cold tier (both copies) instead of deleting one, and would make the
       * rolled-up count overstate the retirement. A file with no duplicates still plans a roll-up, which
       * is precisely the case RUFU-279 could not converge.
       */
      const rollup = planned.changed
        ? planLongTermMemoryRollup({ content: planned.content, targetBytes: hotTargetBytes })
        : planLongTermMemoryRollup({ content, targetBytes: hotTargetBytes });
      const collapseOnlyConverges = Buffer.byteLength(planned.content, "utf8") <= budgetBytes;
      const finalContent = rollup.changed ? rollup.content : planned.content;

      result.overBudget += 1;
      result.duplicateSectionsCollapsed += planned.duplicateSectionsCollapsed;
      result.conflictsRetained += planned.conflictsRetained;
      await emitFinding({
        target,
        bytes,
        entryCount: planned.entriesBefore,
        duplicatesFound: planned.duplicateSectionsCollapsed > 0,
        conflictsFound: planned.conflictsRetained > 0,
        tooLarge: false,
        collapseCanConverge: planned.duplicateSectionsCollapsed > 0 && collapseOnlyConverges,
        retirementCanConverge: rollup.changed && rollup.converged,
        retirementMode: "whole-file",
        collapseEvaluated: true,
        // FNXC:MemoryRenderTruth 2026-12-17-23:20 (RUFU-822): the ONLY arm that measured render
        // truth from parsed disk bytes; streamed/too-large arms intentionally carry no render keys.
        renderTruth: computeRenderTruth(target, content),
      });
      if (planned.changed || rollup.changed) {
        pending.push({
          target,
          original: content,
          planned,
          rollup: rollup.changed ? rollup : null,
          finalContent,
          newline: parseMemoryFile(content).newline,
          archivePath: rollup.changed && rollup.archivedSections.length > 0
            ? join(dirname(target.path), archiveMemoryFileName(new Date(now())))
            : null,
          bytesBefore: bytes,
          entryCountBefore: planned.entriesBefore,
        });
      }
    } catch (error) {
      result.failures += 1;
      options.log?.warn?.(`long-term memory maintenance failed for ${target.path}: ${describe(error)}`);
      await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.failed, {
        target: auditTargetFor(target),
        metadata: { ...identityOf(target), stage: "read" },
      });
    }
  }

  /*
  FNXC:MemoryBackupShape 2026-12-12-06:05 (RUFU-1162, AC9):
  Two suppressions, both named: a target this pass rewrites (it is in `pending`, so the rewrite lands
  the file back under the ceiling in this same pass) and a target the pass already announced as
  non-convergent (the RUFU-965 notice is that file's named route). What survives is the silent case:
  unwritable for appends, still convergent, nothing rewritten, no existing notice.
  */
  const pendingPaths = new Set(pending.map((item) => item.target.path));
  /*
   * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
   * A streamed target this pass rewrites is suppressed from the write-ceiling findings exactly as a
   * whole-file one is: the streamed retirement lands the file back down, and the standing finding is
   * the silent case AC9 exists for.
   */
  for (const item of streamedPending) pendingPaths.add(item.target.path);
  const announcedPaths = new Set(result.nonConvergentFindings.map((finding) => finding.path));
  result.writeCeilingFindings = writeCeilingCandidates
    .filter((candidate) => !pendingPaths.has(candidate.target.path) && !announcedPaths.has(candidate.target.path))
    .map((candidate) => ({
      kind: "write-ceiling" as const,
      scope: candidate.target.scope,
      ...(candidate.target.agentId ? { agentId: candidate.target.agentId } : {}),
      path: candidate.target.path,
      bytes: candidate.bytes,
      budgetBytes,
      ceilingBytes: candidate.decision.ceilingBytes,
      headroomBytes: candidate.decision.ceilingBytes - candidate.bytes,
      refusal: "file-over-ceiling" as const,
    }));

  if (pending.length === 0 && streamedPending.length === 0) {
    /*
    FNXC:MemorySnapshotRetention 2026-12-01-13:48 (RUFU-1301):
    This is the arm that used to freeze a snapshot directory forever. See the block above the seam for the
    measured 31-against-14 state it produced; the floor is why this is not a directory walk every 5 min.
    */
    if (snapshotRetentionDue(options.rootDir, now())) {
      await runSnapshotRetention();
      /*
       * FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
       * The unmanaged-copy census (AC7) rides the HOURLY retention sweep, not every rewrite pass: it is
       * a bounded walk (500 entries, depth 3, symlink-free) whose findings change on the order of days,
       * and the no-pending arm is the only one that runs when the project has stopped rewriting. It is
       * gated on the real-manager path because RUFU-441 forbids calling the real manager behind an
       * injected seam, and best-effort: a census failure must not fail the pass.
       */
      if (!options.createBackup) {
        const census = await snapshotManager.findUnmanagedMemoryCopies().catch(() => null);
        if (census) result.unmanagedMemoryCopies = census.findings;
      }
    }
    return result;
  }

  /*
   * FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
   * No rewrite without a backup COVERING THAT FILE, taken in this sweep or proven already covered.
   * The scope-level `backupCoversScope` check RUFU-441 relied on is a lie at per-file granularity: a
   * snapshot "covering the whole tree" is inferred from directory layout, so a tree holding project/
   * and agents/ directories but not the one file about to be rewritten still reads as covered. The
   * real-manager path now proves coverage per file (byte-identical content at the snapshot's relative
   * path, newest snapshot wins) and creates a TARGETED snapshot holding exactly the uncovered files -
   * never a whole-tree copy, which on a 1.6 GB tree was 1.6 GB of I/O to protect one rewritten file.
   * An injected `createBackup` keeps the whole-tree contract untouched: the injection owns both halves
   * (RUFU-441), and the real manager is never called behind it.
   */
  let receipt: LongTermMemoryBackupReceipt | null = null;
  let failureStage: LongTermMemoryFailureStage | null = null;
  const coveredRelPaths = new Set<string>();
  const targetedRelPaths = new Set<string>();

  if (options.createBackup) {
    try {
      receipt = await options.createBackup();
    } catch (error) {
      options.log?.warn?.(`long-term memory maintenance skipped ${pending.length + streamedPending.length} rewrite(s): backup failed (${describe(error)})`);
      failureStage = isDiskSpaceFailure(error) ? "disk-space" : "backup";
    }
  } else {
    const uncovered: PendingRewrite[] = [];
    for (const item of pending) {
      const relPath = snapshotRelPathForTarget(item.target);
      const covering = await snapshotManager
        .findCoveringSnapshot([{ relPath, content: Buffer.from(item.original, "utf8") }])
        .catch((error: unknown) => {
          options.log?.warn?.(`long-term memory coverage probe failed for ${relPath}: ${describe(error)}`);
          return null;
        });
      if (covering) coveredRelPaths.add(relPath);
      else uncovered.push(item);
    }
    result.snapshotCoveredFiles = [...coveredRelPaths].sort();
    /*
     * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
     * A streamed target is never content-probed: holding the file to compare against an existing
     * snapshot is exactly the unbounded read this path exists to avoid. It always routes to the
     * targeted snapshot, which copies the current bytes itself - the backup-first guarantee, at one
     * file's copy per pass.
     */
    if (uncovered.length === 0 && streamedPending.length === 0) {
      // Every file this pass rewrites is already covered by an existing snapshot: create nothing.
      receipt = { scope: undefined };
    } else {
      try {
        await snapshotManager.createTargetedBackup([
          ...uncovered.map((item) => ({
            sourcePath: item.target.path,
            snapshotRelPath: snapshotRelPathForTarget(item.target),
          })),
          ...streamedPending.map((item) => ({
            sourcePath: item.target.path,
            snapshotRelPath: snapshotRelPathForTarget(item.target),
          })),
        ]);
        result.createdSnapshot = true;
        for (const item of uncovered) targetedRelPaths.add(snapshotRelPathForTarget(item.target));
        for (const item of streamedPending) targetedRelPaths.add(snapshotRelPathForTarget(item.target));
        receipt = { scope: undefined };
      } catch (error) {
        options.log?.warn?.(`long-term memory maintenance skipped ${uncovered.length + streamedPending.length} rewrite(s): targeted backup failed (${describe(error)})`);
        failureStage = isDiskSpaceFailure(error) ? "disk-space" : "backup";
      }
    }
  }

  if (failureStage) {
    for (const item of [...pending, ...streamedPending]) {
      result.failures += 1;
      await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.failed, {
        target: auditTargetFor(item.target),
        metadata: pendingFailureMetadata(item, failureStage),
      });
    }
    await runSnapshotRetention();
    return result;
  }

  if (!receipt) {
    for (const item of [...pending, ...streamedPending]) {
      result.failures += 1;
      await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.failed, {
        target: auditTargetFor(item.target),
        metadata: pendingFailureMetadata(item, "backup"),
      });
    }

    /*
    FNXC:MemorySnapshotRetention 2026-12-01-13:48 (RUFU-1301):
    RUFU-441 reached eviction only on the path where a snapshot succeeded. A failed snapshot returns here,
    and the pass then leaves the directory un-swept for as long as the failure lasts — which is the failure
    mode that grows it fastest, because the rewrites stay pending and every retry pays another copy before
    it fails. What a sweep would remove here is over-retention snapshots and abandoned staging trees; both
    are exactly as stale after a failed copy as after a successful one, and a rule that keeps `retention
    >= 1` cannot collect the newest snapshot. Still best-effort inside `runSnapshotRetention`.
    */
    await runSnapshotRetention();
    return result;
  }

  /*
   * FNXC:MemorySnapshotRetention 2026-11-05-10:28 (RUFU-441):
   * A snapshot that nothing ever evicts is an unbounded disk leak, not a safety net: this sweep runs at
   * engine startup and in maintenance batch 1 with no cadence gate of its own, so its frequency is the
   * maintenance tick — `settings.maintenanceIntervalMs`, whose shipped default is 300 000 (5 min ⇒ up to
   * 288 passes a day; the engine's nullish fallback of 900 000 would be 96). Every pass with a pending
   * rewrite leaves a full copy of both memory trees behind — including copies taken for rewrites that were
   * later refused, because acquisition happens before the write. So the pass mirrors the
   * create-then-cleanup pairing `fn memory-backup --create` already uses (`runMemoryBackupCommand`),
   * scoped to the pass rather than to a target, and reads `memoryBackupRetention` through the same
   * manager that read `memoryBackupDir`/`memoryBackupScope`.
   *
   * Two properties the rest of this block must not lose, plus one widening from RUFU-1301:
   * 1. It runs after a snapshot SUCCEEDED, and now also after one FAILED. The old guard existed to avoid
   *    scanning a directory the pass never grew; what it would find is over-retention snapshots and
   *    abandoned staging trees, which are exactly as stale after a failed copy as after a successful one,
   *    and a rule that keeps `retention >= 1` can never collect the newest snapshot.
   * 2. It is best-effort. `cleanupOldBackups()` already swallows its own listing and per-directory `rm`
   *    errors, so a partial eviction returns quietly in production; an injected seam that rejects must
   *    likewise neither reject this pass nor change its audit outcome. Losing the eviction is a disk cost,
   *    failing the consolidation would be data loss.
   */
  await runSnapshotRetention();

  for (const item of pending) {
    const identity = identityOf(item.target);
    /*
     * FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
     * Coverage is judged per file on the real-manager path (the covered set above, or the targeted
     * snapshot this pass created). The scope-level check stays the contract for the injected seam,
     * where the injection owns the snapshot half and `backup-scope` remains its only refusal stage.
     */
    const relPath = snapshotRelPathForTarget(item.target);
    const covered = options.createBackup
      ? backupCoversScope(receipt, item.target.scope)
      : coveredRelPaths.has(relPath) || targetedRelPaths.has(relPath);
    if (!covered) {
      result.failures += 1;
      await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.failed, {
        target: auditTargetFor(item.target),
        metadata: { ...identity, stage: "backup-scope", bytes: item.bytesBefore, backupScope: receipt.scope ?? "unknown" },
      });
      continue;
    }

    try {
      const current = await readFile(item.target.path, "utf8");
      if (current !== item.original) {
        // Someone wrote the file after we planned. Their bytes win and the next sweep re-plans; a
        // maintenance rewrite must never overwrite a concurrent append. The cold tier is gated on the
        // SAME proof: an archive append whose hot sections were refused would duplicate author text
        // into a second file with nothing removed from the first.
        result.failures += 1;
        const fresh = consolidateLongTermMemoryContent(current);
        await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.failed, {
          target: auditTargetFor(item.target),
          metadata: {
            ...identity,
            stage: "concurrent-write",
            bytes: Buffer.byteLength(current, "utf8"),
            duplicateSectionsCollapsed: fresh.duplicateSectionsCollapsed,
          },
        });
        continue;
      }

      /*
       * FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665):
       * Archive BEFORE the hot shrink, and read it back before anything leaves the hot file. The two
       * failure shapes are not equally acceptable: writing the hot file first and then failing the
       * archive would DISCARD author content, which is the one outcome this module exists to make
       * impossible. This order can only ever fail toward duplication -- an archive append with the hot
       * file untouched means the section briefly exists in two places, which is a tidiness problem an
       * operator can see and repair, not a loss. A failed archive write therefore records stage `write`
       * and leaves the hot file byte-identical.
       */
      let archiveWrittenTo: string | null = null;
      if (item.rollup && item.archivePath && item.rollup.archivedSections.length > 0) {
        let existingArchive: string | null = null;
        try {
          if (existsSync(item.archivePath)) existingArchive = await readFile(item.archivePath, "utf8");
        } catch (error) {
          result.failures += 1;
          options.log?.warn?.(`long-term memory cold tier unreadable for ${item.archivePath}: ${describe(error)}`);
          await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.failed, {
            target: auditTargetFor(item.target),
            metadata: { ...identity, stage: "read", bytes: item.bytesBefore },
          });
          continue;
        }
        const merged = mergeSectionsIntoArchive({
          existing: existingArchive,
          sectionsToAppend: item.rollup.archivedSections,
          newline: item.newline,
        });
        try {
          if (!existingArchive) await mkdir(dirname(item.archivePath), { recursive: true });
          await writeFile(item.archivePath, merged.content, "utf8");
          const archiveReadBack = await readFile(item.archivePath, "utf8");
          /*
           * FNXC:MemoryBudget 2026-11-20-12:40 (RUFU-665):
           * Byte equality against what this process just wrote proves the WRITE landed; it does not prove
           * the MOVED CONTENT survived, because the merge that produced those bytes is the very code that
           * could have decided a section was already cold and skipped it. So every moved section's exact
           * text is required to be present in the bytes read back from disk — the loss-free claim rests on
           * the file, not on the writer's return value.
           *
           * A miss needs no restore, and that is the point of the archive-first order above: the hot file
           * has not been touched yet, so refusing here leaves the author's content exactly where it was,
           * in one place, with the failure recorded. A restore would only be the remedy for an order that
           * shrank the hot file first.
           */
          const missing = movedSectionsMissingFromArchive(
            archiveReadBack,
            item.rollup.archivedSections,
            item.newline,
          );
          if (archiveReadBack !== merged.content || missing.length > 0) {
            result.failures += 1;
            options.log?.warn?.(
              `long-term memory cold tier verify refused the roll-up for ${item.archivePath}: ` +
                `${missing.length} of ${item.rollup.archivedSections.length} moved sections absent after read-back`,
            );
            await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.failed, {
              target: auditTargetFor(item.target),
              metadata: { ...identity, stage: "verify", bytes: item.bytesBefore, rolledUpSections: merged.appended },
            });
            continue;
          }
          archiveWrittenTo = item.archivePath;
        } catch (error) {
          result.failures += 1;
          options.log?.warn?.(`long-term memory cold tier write failed for ${item.archivePath}: ${describe(error)}`);
          await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.failed, {
            target: auditTargetFor(item.target),
            metadata: { ...identity, stage: "write", bytes: item.bytesBefore },
          });
          continue;
        }
      }

      await writeFile(item.target.path, item.finalContent, "utf8");
      const written = await readFile(item.target.path, "utf8");
      if (written !== item.finalContent) {
        result.failures += 1;
        await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.failed, {
          target: auditTargetFor(item.target),
          metadata: { ...identity, stage: "verify", bytes: item.bytesBefore, bytesAfterRewrite: Buffer.byteLength(written, "utf8") },
        });
        continue;
      }

      const movedSections = archiveWrittenTo ? item.rollup?.archivedSections.length ?? 0 : 0;
      /*
       * FNXC:MemoryBudget 2026-11-20-10:24 (RUFU-665):
       * `rolledUpBytes` is the RETIREMENT delta only, not `bytesBefore - bytesAfter`. The two differ
       * whenever a sweep also collapsed duplicates, and the row already reports the collapse separately
       * as `duplicateSectionsCollapsed`; a key named for the move that also counted the collapse would
       * make "how much did retirement free?" unanswerable, which is the one number this row exists to
       * give an operator deciding whether to trust the cold tier.
       */
      const movedBytes = archiveWrittenTo ? Math.max(0, item.rollup?.rolledUpBytes ?? 0) : 0;
      result.rewritten += 1;
      result.rolledUpSections += movedSections;
      result.rolledUpBytes += movedBytes;
      const bytesAfter = Buffer.byteLength(written, "utf8");
      result.bytesToHotTarget += Math.max(0, bytesAfter - hotTargetBytes);
      await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.consolidated, {
        target: auditTargetFor(item.target),
        metadata: {
          ...identity,
          // FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163): which path produced this row. The
          // whole-file path is the original one; `streamed` rows are emitted by the loop below.
          retirementMode: "whole-file",
          bytesBefore: item.bytesBefore,
          bytesAfter,
          budgetBytes,
          hotTargetBytes,
          entryCountBefore: item.entryCountBefore,
          entryCountAfter: countMemoryEntries(written),
          duplicateSectionsCollapsed: item.planned.duplicateSectionsCollapsed,
          conflictsRetained: item.planned.conflictsRetained,
          // Counts only. The cold tier's FILENAME, path, date and headings live in the file itself and
          // in the debug line below, never in a queryable row: an archive name is a dated path, and a
          // dated path is exactly the kind of value the memory audit contract keeps out of run-audit.
          rolledUpSections: movedSections,
          rolledUpBytes: movedBytes,
          // Task premise 4: after a rewrite that still exceeds the bound, the original breach row and
          // this number together put BOTH the pre- and post-rewrite breach on the record. A converged
          // roll-up flips this to false, which is the durable proof that the sweep converged.
          stillOverBudget: bytesAfter > budgetBytes,
        },
      });
      options.log?.debug?.(
        `long-term memory consolidated (${auditTargetFor(item.target)}): ${item.entryCountBefore} -> ${countMemoryEntries(written)} entries, ` +
          `${item.bytesBefore} -> ${bytesAfter} bytes (budget ${budgetBytes}, hot target ${hotTargetBytes}, ` +
          `collapsed ${item.planned.duplicateSectionsCollapsed}, rolled up ${movedSections}${archiveWrittenTo ? ` into ${archiveWrittenTo}` : ""}).`,
      );
    } catch (error) {
      result.failures += 1;
      options.log?.warn?.(`long-term memory rewrite failed for ${item.target.path}: ${describe(error)}`);
      await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.failed, {
        target: auditTargetFor(item.target),
        metadata: { ...identity, stage: "write", bytes: item.bytesBefore },
      });
    }
  }

  /*
   * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
   * The streamed application loop. Same coverage doctrine as the whole-file loop (one receipt for the
   * pass, per-file proof on the real-manager path, `backupCoversScope` on the injected seam), then the
   * streaming module's own ordering: re-verify the scanned bytes -> cold tier first with a read-back
   * proof per chunk -> hot shrink last through a verified temp rename. Every refusal leaves the hot
   * file byte-identical and records an EXISTING stage; a streamed consolidated row carries no collapse
   * counts because a streamed pass never evaluated them.
   */
  for (const item of streamedPending) {
    const identity = identityOf(item.target);
    const relPath = snapshotRelPathForTarget(item.target);
    const covered = options.createBackup
      ? backupCoversScope(receipt, item.target.scope)
      : coveredRelPaths.has(relPath) || targetedRelPaths.has(relPath);
    if (!covered) {
      result.failures += 1;
      await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.failed, {
        target: auditTargetFor(item.target),
        metadata: { ...identity, stage: "backup-scope", bytes: item.bytesBefore, backupScope: receipt.scope ?? "unknown", retirementMode: "streamed" },
      });
      continue;
    }

    const applied = await applyStreamedLongTermRetirement({
      path: item.target.path,
      scan: item.scan,
      archivePath: item.archivePath,
      archivePreamble: archiveMemoryPreamble(item.scan.newline),
    });
    if (applied.outcome === "refused") {
      result.failures += 1;
      options.log?.warn?.(
        `long-term memory streamed retirement refused for ${item.target.path} (${applied.stage ?? "unknown"}): ${applied.detail ?? "no detail"}`,
      );
      await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.failed, {
        target: auditTargetFor(item.target),
        metadata: { ...identity, stage: applied.stage, bytes: item.bytesBefore, retirementMode: "streamed" },
      });
      continue;
    }

    result.rewritten += 1;
    result.rolledUpSections += applied.sectionsRetired;
    result.rolledUpBytes += applied.retiredBytes;
    result.bytesToHotTarget += Math.max(0, applied.bytesAfter - hotTargetBytes);
    const entryCountAfter = Math.max(0, item.entryCountBefore - applied.sectionsRetired);
    await safeAudit(options.audit, LONG_TERM_MEMORY_AUDIT_EVENTS.consolidated, {
      target: auditTargetFor(item.target),
      metadata: {
        ...identity,
        retirementMode: "streamed",
        bytesBefore: applied.bytesBefore,
        bytesAfter: applied.bytesAfter,
        budgetBytes,
        hotTargetBytes,
        entryCountBefore: item.entryCountBefore,
        entryCountAfter,
        rolledUpSections: applied.sectionsRetired,
        rolledUpBytes: applied.retiredBytes,
        stillOverBudget: applied.bytesAfter > budgetBytes,
      },
    });
    options.log?.debug?.(
      `long-term memory streamed retirement (${auditTargetFor(item.target)}): ${item.entryCountBefore} -> ${entryCountAfter} entries, ` +
        `${applied.bytesBefore} -> ${applied.bytesAfter} bytes (per-pass bound ${maxBytes}, hot target ${hotTargetBytes}` +
        `${applied.resumedFromPriorAppend ? ", resumed a prior append" : ""}).`,
    );
  }

  return result;
}

/** Best-effort audit: an absent or hostile sink must never change what the sweep did to the files. */
async function safeAudit(
  audit: LongTermMemoryAuditEmit,
  eventType: string,
  payload: { target: string; metadata: Record<string, unknown> },
): Promise<void> {
  try {
    await audit(eventType, payload);
  } catch {
    // Telemetry is not a lifecycle dependency; the durable evidence is the file plus its backup.
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/*
 * FNXC:MemorySnapshotRetention 2026-11-05-10:28 (RUFU-441):
 * `memoryBackupRetention` reaches this module straight from project settings, and unlike
 * `autoBackupRetention` it has no server-side range check on the settings write path (the route validates
 * that DB-backup key through `validateBackupRetention`, which accepts 1-100; the memory key is unchecked,
 * and the dashboard flags an out-of-range value in the form without the write path refusing it). Before
 * RUFU-441 an out-of-range value was inert here because nothing on this path evicted; now that the pass
 * reads its own retention, a count below 1 would make the eviction delete the snapshot this very pass
 * took, breaking the "no backup, no write" guarantee one step after honoring it. The floor therefore
 * belongs where the value is consumed: `cleanupOldBackups()` is shared with `fn memory-backup --create`
 * and `packages/core/src/memory/memory-backup.ts` stays unmodified. An unset or valid value passes through
 * untouched, so the manager's own constructor defaults remain the single source of truth.
 */
function withEvictableRetention(settings?: Partial<ProjectSettings>): Partial<ProjectSettings> | undefined {
  const configured = settings?.memoryBackupRetention;
  if (typeof configured !== "number" || configured >= 1) return settings;
  return { ...settings, memoryBackupRetention: 1 };
}
