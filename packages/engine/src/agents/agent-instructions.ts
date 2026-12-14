import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, resolve, relative, normalize, sep, dirname } from "node:path";
import {
  readProjectMemory,
  buildMemoryPreSteeringNudge,
  buildPerTurnMemoryRecallCue,
  buildOperatorLanguageDirective,
  type Agent,
  type AgentMemoryInclusionMode,
  type AgentRatingSummary,
  type AgentStore,
  type PluginPromptSurface,
  type Settings,
  type StashSecretsReader,
} from "@fusion/core";
import type { PluginRunner } from "../plugins/plugin-runner.js";
import { buildRequestVolatileContext } from "../execution/prompt-layers.js";
import { createLogger } from "../logger.js";
import { readAgentMemoryWorkspaceLongTerm } from "../agent-tools.js";
import { buildMemoryIndex, buildMemoryHeadingIndex } from "./agent-memory-index.js";
/*
FNXC:MemoryInlineClamp 2026-11-21-06:49 (RUFU-824): `MAX_MEMORY_LENGTH` moved to the dependency-free leaf
`./memory-limits.ts` and is re-exported here so the existing `import { MAX_MEMORY_LENGTH } from
"../agents/agent-instructions.js"` sites in `agent-instructions.test.ts` and `agent-self-improve.test.ts`
keep resolving. The re-export is also the drift guard: `agent-self-improve.test.ts` builds
`MAX_MEMORY_LENGTH + 1` from THIS export and expects `createUpdateIdentityTool` to refuse it, which is now
true by construction rather than because two literals happen to match.
*/
import { MAX_MEMORY_LENGTH } from "./memory-limits.js";
export { MAX_MEMORY_LENGTH };
import { parseMemoryFile, renderMemoryFile } from "../memory/memory-budget.js";

const log = createLogger("agent-instructions");

const MAX_INSTRUCTIONS_PATH_LENGTH = 500;
export const MAX_INSTRUCTIONS_TEXT_LENGTH = 50_000;
export const MAX_SOUL_LENGTH = 10_000;

/*
FNXC:IdentitySnapshotPerObject 2026-12-13-23:50 (RUFU-1218):
The Identity Snapshot used to print ONE combined number under the `instructions` label — the joined
length of inline instructions + instruction file + memory + rating feedback — so a lane whose memory
sat near MAX_MEMORY_LENGTH read an `instructions` size above MAX_INSTRUCTIONS_TEXT_LENGTH and
concluded its directives had been silently truncated (measured: agent-3ac88b82 filed two privileged
config-write escalations on that figure while its real instruction objects were ~10 KB and ~7.5 KB,
both far under the ceiling). The only clamps in that pipeline were per-object (trimAndClamp on
instructionsText, the instruction file body, and soul), and their sole disclosure was a log.warn on
engine stderr — unreadable by the agent, which is why the per-object measurements below are produced
AT the clamp site, from the same computation that produced the render, and consumed by the snapshot
renderer instead of a size re-derived from the joined string.

Measurement contract: each report carries its state, the trimmed input length (sourceChars), the
rendered post-clamp length (renderedChars), the ceiling applied (maxChars), the dropped amount
(clampedChars), and an 8-char hash of the rendered text. A count is only ever present for an object
the producer actually measured — unset/empty/absent/rejected/unreadable objects carry no counts, so a
failed read can never render as `0 chars`. This inventory is metadata: it must never enter a prompt
string other than the per-tick Identity Snapshot renderer, and never the serialized system prompt
(RUFU-267). Ceilings are NOT tuned here — MAX_INSTRUCTIONS_TEXT_LENGTH, MAX_SOUL_LENGTH and
MAX_MEMORY_LENGTH stay byte-identical; this card changes only what is reported.
*/

export type InstructionClampObjectState = "unset" | "empty" | "loaded" | "clamped";

export type InstructionFileClampState =
  | "unset"
  | "rejected"
  | "absent"
  | "unreadable"
  | "empty"
  | "loaded"
  | "clamped";

/** Per-object clamp measurement for an instruction-family object with a numeric ceiling. */
export interface InstructionClampReport {
  state: InstructionClampObjectState;
  /** Trimmed input length. Absent when there was no input to measure (unset/empty). */
  sourceChars?: number;
  /** Post-clamp length actually rendered. Absent when nothing rendered. */
  renderedChars?: number;
  /** `sourceChars - renderedChars`; 0 when nothing was dropped. */
  clampedChars?: number;
  /** The ceiling applied to this object. Stated even on state-only rows so the line names its own limit. */
  maxChars: number;
  /** 8-char sha256 of the rendered text. Absent when nothing rendered. */
  renderedHash?: string;
}

/** Per-object clamp measurement for the instruction FILE, including its non-size failure states. */
export interface InstructionFileClampReport {
  /** `rejected` = path failed validation; `absent` = ENOENT; `unreadable` = other read failure. */
  state: InstructionFileClampState;
  sourceChars?: number;
  renderedChars?: number;
  clampedChars?: number;
  maxChars: number;
  renderedHash?: string;
}

/** Performance-feedback measurement. No ceiling applies to the formatted rating-summary block. */
export interface PerformanceFeedbackClampReport {
  state: "unset" | "loaded";
  renderedChars?: number;
  renderedHash?: string;
}

/** One measurement per clamp subject, produced where each clamp runs (see the FNXC block above). */
export interface AgentInstructionClampInventory {
  instructionsText: InstructionClampReport;
  instructionsFile: InstructionFileClampReport;
  performanceFeedback: PerformanceFeedbackClampReport;
  soul: InstructionClampReport;
}

function shortContentHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

function trimAndClamp(value: string, maxLength: number, label: string, agentId: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.length <= maxLength) {
    return trimmed;
  }

  log.warn(`${label} exceeded max length for agent ${agentId}; truncating to ${maxLength} chars`);
  return trimmed.slice(0, maxLength);
}

/** Result of the order-aware inline memory clamp (see {@link clampMemoryKeepingNewest}). */
type MemoryClampResult = {
  /** Content safe to render: at most `maxLength` characters, newest entries always present. */
  text: string;
  /** Character length of the trimmed input before clamping. */
  totalChars: number;
  /** `## ` section count of the input (0 for a heading-less blob). */
  totalSections: number;
  /** Sections entirely absent from {@link text}. */
  omittedSections: number;
  /** Characters of the trimmed input that did not make it into {@link text}. */
  omittedChars: number;
};

const EMPTY_CLAMP: MemoryClampResult = { text: "", totalChars: 0, totalSections: 0, omittedSections: 0, omittedChars: 0 };

/**
 * Keep the LAST `maxChars` characters of `value`, cut on a code-point boundary.
 *
 * This is the tail-side mirror of `clampUtf8` (`./agent-memory-index.ts`) with one deliberate
 * difference: the unit is JS string length (UTF-16 code units), the same unit the inline memory
 * budget is expressed and compared in (`trimmed.length <= maxLength`, per
 * `FNXC:ChatContextBudget 2026-09-16-12:40`, which fixed the byte-vs-code-unit disagreement in the
 * chat demote branch). Mixing bytes and chars here would re-open that defect. A leading low
 * surrogate is dropped so a cut never renders `\uFFFD`.
 */
function keepNewestChars(value: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (value.length <= maxChars) return value;
  const tail = value.slice(value.length - maxChars);
  const first = tail.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? tail.slice(1) : tail;
}

/*
FNXC:CappedInlineRecency 2026-12-13-15:48 (RUFU-1142):
Budget arithmetic for the capped inline slice, named as constants so the bound is an expression a
test can read rather than a literal it must retype. Three bounds must hold jointly at every cap:
`byteLength(inlineBlock) <= share`, `byteLength(kept) >= MIN_KEPT_INLINE_BYTES` whenever bytes were
dropped, and `byteLength(notice) <= INLINE_OMISSION_NOTICE_MAX_BYTES`. They are jointly satisfiable
only because the block floor is DERIVED from everything the block emits: MIN_KEPT_INLINE_BYTES (a
floor on KEPT content — the incumbent inline-share floor's value, carried forward, not lowered)
plus INLINE_OMISSION_NOTICE_MAX_BYTES (a CEILING on the notice, measured: the widest real render is
289 bytes, so 320 keeps headroom for digit growth and the notice is never shortened to fit) plus
INLINE_BLOCK_OVERHEAD_BYTES (the one newline between notice and slice plus the 3-byte U+2026
ellipsis — every byte the block emits besides notice text and kept slice). A floor naming only the
notice and the content is one byte short of the block it bounds. The kept budget subtracts the
CEILING, never the notice's rendered length: subtracting a rendered length ties the bound to how
many digits K happened to print and makes the notice's own K figure circular. Chain: notice <= 320
=> block <= 320 + 4 + (share - 4 - 320) = share; share >= 580 => kept >= 256.
*/
export const MIN_KEPT_INLINE_BYTES = 256;
export const INLINE_OMISSION_NOTICE_MAX_BYTES = 320;
export const INLINE_BLOCK_OVERHEAD_BYTES = 4;
export const INLINE_SHARE_MIN_BYTES =
  MIN_KEPT_INLINE_BYTES + INLINE_OMISSION_NOTICE_MAX_BYTES + INLINE_BLOCK_OVERHEAD_BYTES;

/**
 * Keep the LAST `maxBytes` UTF-8 bytes of `value`, cut on a code-point boundary.
 *
 * FNXC:CappedInlineRecency 2026-12-13-15:48 (RUFU-1142):
 * The byte-side sibling of the two clamps above, added because the capped inline branch's budget is
 * expressed in BYTES (see `FNXC:ChatContextBudget 2026-09-16-12:40`, which fixed the byte-versus-char
 * disagreement in the chat demote branch) while `keepNewestChars` cuts in UTF-16 code units and
 * `clampUtf8` (`./agent-memory-index.ts`) is the same-unit FRONT cut this mirrors on the opposite
 * side. Reusing either for a byte budget would re-open that defect: a char-side cut of multi-byte
 * content keeps up to 3x the intended bytes, and a front cut drops the freshest content, which is
 * exactly the recency inversion this card removes.
 *
 * Cheap by construction: every UTF-16 code unit encodes to at least one UTF-8 byte, so the last
 * `maxBytes` code units always hold at least `maxBytes` bytes; the loop then drops leading units
 * until the byte length fits — bounded by the budget, never a whole-string scan. A leading lone
 * surrogate is dropped so a cut never renders `\uFFFD`.
 */
function keepNewestBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let tail = value.slice(Math.max(0, value.length - maxBytes));
  while (Buffer.byteLength(tail, "utf8") > maxBytes) {
    tail = tail.slice(1);
  }
  // A cut can land inside a surrogate pair: never start on a lone surrogate (it renders U+FFFD).
  const first = tail.charCodeAt(0);
  const next = tail.charCodeAt(1);
  const pairComplete = next >= 0xdc00 && next <= 0xdfff;
  const loneLead = first >= 0xd800 && first <= 0xdbff && !pairComplete;
  const loneTrail = first >= 0xdc00 && first <= 0xdfff;
  return loneLead || loneTrail ? tail.slice(1) : tail;
}

/**
 * Order-aware inline memory clamp: prefer the NEWEST entries instead of the oldest.
 *
 * FNXC:MemoryInlineClamp 2026-10-29-12:55 (RUFU-443):
 * `trimAndClamp` returns `trimmed.slice(0, maxLength)`, i.e. the HEAD of the file. Because
 * `fn_memory_append` writes at the END of a long-term memory file, that head-slice inverts recency:
 * the freshest lesson is structurally guaranteed to be the first thing dropped. Measured on
 * production `.fusion/agent-memory/agent-6774b4e6/MEMORY.md` (365,204 chars): the render cut at
 * exactly 50,000 chars mid-sentence (`… the grep signature is a repeated\n  `reason: "`), 174 of 205
 * sections (85%) never reached the prompt, and nothing in the prompt said they existed — the only
 * trace was a server-side `log.warn`.
 *
 * Contract:
 * - Fits (chars) → byte-identical pass-through, zero omissions (no notice may ever fire here).
 * - Over budget, structured → keep the file preamble plus the NEWEST suffix of `## ` sections that
 *   fits, in original relative order, reusing `parseMemoryFile`/`renderMemoryFile` so kept sections
 *   are byte-for-byte source (no re-derivation of `## ` parsing, and no dedupe — collapsing is
 *   RUFU-279's maintenance lane).
 * - Over budget, newest section alone too large → keep that section's tail (preamble first, when it
 *   fits): the newest content is never dropped wholesale.
 * - Over budget, no `## ` headings → keep the tail characters, not the head.
 *
 * Pure and deterministic (no Date, no randomness, no I/O) so a repeated same-role build stays
 * byte-stable; the omission is reported by the caller in-prompt, never only in the log.
 *
 * Cost: the over-budget path parses the whole file once (measured 82 ms on the largest production
 * file, 6.9 MB / 15,986 sections) to reuse `parseMemoryFile` rather than re-deriving `## ` parsing.
 * That is the same order as the file read + `.trim()` already paid upstream, and the append tool
 * parses these files on every write via `countMemoryEntries`. The within-budget path never parses.
 *
 * FNXC:CappedMemoryParseWork 2026-11-29-05:21 (RUFU-1143):
 * Requirement change: this paragraph is the canonical statement of what the clamp costs, because two
 * comments in `formatMemorySection` described that cost from outside and got it wrong - both asserted
 * that the #3620 bound `workspaceTrimmed` used to provide had survived the hoist untouched, and one of
 * them asserted that the clamp held the parse inside the prompt's own budget. The guard below is a
 * LENGTH guard on the INPUT, so the parse and the render have different bounds, and only the render's
 * bound is `maxLength`:
 * - rendered output: at most `maxLength` characters, always;
 * - parse input: the WHOLE trimmed source whenever that source exceeds `maxLength`, and ZERO parses
 *   at or under it - the exact-budget / budget+1 pair in `agent-memory-parse-work.test.ts` pins both
 *   sides, so the guard cannot silently stop working;
 * - the capped chat branch paid ZERO parses here before RUFU-824 hoisted this clamp above branch
 *   selection, and pays one per oversized source after it;
 * - per chat turn the count is doubled: `resolveAgentInstructionPartsWithRatings` builds the memory
 *   section twice per call when the caller passes an agent store (both production chat call sites
 *   do; the count is one build without a store). Measured, not inferred;
 * - `buildMemoryHeadingIndex` runs its OWN cheaper heading scan over this clamp's bounded output.
 *   Conflating that scan with the parse above is what produced the false sentence.
 *
 * The price is ACCEPTED, as a decision with figures rather than a property of the codebase. Measured
 * here (min of 3 repeats): 0.4 ms per parse on a 68K-char file, 32.9 ms on the 7.23 MB / 15,986-section
 * shape, 2.11-2.20x time at 2x input. Reasons, strongest first: it is a constant factor (~3x) on the
 * whole-file read + `.trim()` the same call already performs, and that pre-existing read measured
 * 2.0-3.06x, so this parse is not the fastest-growing term in the path; every engine lane has paid it
 * since RUFU-443, so the hoist moved chat to parity instead of to something new; and the population
 * that pays it shrinks as RUFU-279 / RUFU-665 converge long-term memory under the write-time budget.
 * Both bounded readings cost more than they save: a head slice re-inverts the recency RUFU-824 exists
 * to remove, and a raw `"## "` scan re-derives heading parsing plus reaches into `parseMemoryFile`,
 * which is RUFU-279's consolidation-owned module. The acknowledged weakness: an oversized source stays
 * legal indefinitely, because `fn_memory_append` must never refuse a write. Reopen this decision if
 * added work reaches 200 ms per chat turn or growth exceeds ~2.5x at 2x input.
 *
 * Deliberately NOT changed here (forbidden dispositions of RUFU-443): `MAX_MEMORY_LENGTH` is not
 * raised (`FNXC:ChatContextBudget 2026-08-20-11:56` records why 50,000 chars ≈ 14K tokens is the
 * chat-window-safe number), `fn_memory_append` does not refuse writes, and no memory file on disk is
 * reordered or trimmed without RUFU-279's backup gate. The relationship between this clamp and
 * `MEMORY_LONG_TERM_BYTE_BUDGET` is documented in `docs/memory-plugin-contract.md` §1.2/§1.5.
 */
function clampMemoryKeepingNewest(trimmed: string, maxLength: number): MemoryClampResult {
  if (!trimmed) return EMPTY_CLAMP;
  if (maxLength <= 0) return { ...EMPTY_CLAMP, totalChars: trimmed.length, omittedChars: trimmed.length };
  if (trimmed.length <= maxLength) {
    return { text: trimmed, totalChars: trimmed.length, totalSections: 0, omittedSections: 0, omittedChars: 0 };
  }

  const parts = parseMemoryFile(trimmed);
  if (parts.sections.length === 0) {
    const text = keepNewestChars(trimmed, maxLength);
    return {
      text,
      totalChars: trimmed.length,
      totalSections: 0,
      omittedSections: 0,
      omittedChars: trimmed.length - text.length,
    };
  }

  const totalSections = parts.sections.length;
  const allLines = [...parts.preamble, ...parts.sections.flatMap((section) => section.lines)];
  const lineCount = allLines.length;
  const preambleLines = parts.preamble.length;
  const newlineLen = parts.newline.length;
  const trailing = parts.trailingNewline ? newlineLen : 0;

  // Prefix sums over line lengths → the exact rendered length of any section suffix, so the search
  // never allocates a candidate string per section (production files carry 890+ sections).
  const prefix = new Array<number>(lineCount + 1).fill(0);
  for (let i = 0; i < lineCount; i += 1) prefix[i + 1] = prefix[i] + allLines[i]!.length;

  const sectionStart: number[] = [];
  let cursor = preambleLines;
  for (const section of parts.sections) {
    sectionStart.push(cursor);
    cursor += section.lines.length;
  }

  // `renderMemoryFile(parts, sections.slice(i))` renders preamble + lines[i..end] joined by the
  // file's newline, so its length is the two line sums plus (keptLines - 1) separators.
  const renderedLength = (sectionIndex: number): number => {
    const start = sectionStart[sectionIndex]!;
    const keptLines = preambleLines + (lineCount - start);
    const separators = Math.max(0, keptLines - 1) * newlineLen;
    return prefix[preambleLines] + (prefix[lineCount] - prefix[start]) + separators + trailing;
  };

  // Suffixes only grow as the start index moves older, so the first index that breaks the budget
  // ends the search; the smallest still-fitting index keeps the most history without exceeding it.
  let keptFrom = -1;
  for (let i = totalSections - 1; i >= 0; i -= 1) {
    if (renderedLength(i) > maxLength) break;
    keptFrom = i;
  }

  if (keptFrom < 0) {
    // Even the newest section alone (plus preamble) exceeds the budget: keep that section's tail.
    const newest = parts.sections[totalSections - 1]!;
    const preambleBlock = preambleLines > 0 ? parts.preamble.join(parts.newline) : "";
    const tail = keepNewestChars(newest.text, maxLength - (preambleBlock ? preambleBlock.length + newlineLen : 0));
    const text = preambleBlock && tail ? `${preambleBlock}${parts.newline}${tail}` : keepNewestChars(newest.text, maxLength);
    return {
      text,
      totalChars: trimmed.length,
      totalSections,
      omittedSections: totalSections - 1,
      omittedChars: trimmed.length - text.length,
    };
  }

  const text = renderMemoryFile(parts, parts.sections.slice(keptFrom));
  return {
    text,
    totalChars: trimmed.length,
    totalSections,
    omittedSections: keptFrom,
    omittedChars: trimmed.length - text.length,
  };
}

/**
 * Render the agent-visible omission notice for one clamped memory input.
 *
 * FNXC:MemoryInlineClamp 2026-10-29-12:55 (RUFU-443): AC1 — an omission must never be silent. The
 * numbers come from the same {@link MemoryClampResult} that produced the render, so the notice cannot
 * disagree with what the prompt actually contains, and it names the retrieval path (`fn_memory_search`
 * then `fn_memory_get`) instead of leaving the agent to guess that the file is longer than what it sees.
 *
 * FNXC:MemoryInlineClamp 2026-10-29-13:26 (RUFU-443): the first number is the ACTUAL kept length
 * (`totalChars - omittedChars`), not `maxLength`. A kept section suffix lands short of the budget
 * whenever the next-oldest section does not fit (whole sections are kept, never split), so quoting the
 * budget as if it were the retained size overstated how much of the file the agent has — the same
 * class of imprecision this card exists to remove. The budget is still stated, as its own number.
 */
function formatMemoryClampNotice(scopeLabel: string, clamp: MemoryClampResult, maxLength: number): string {
  const keptChars = clamp.totalChars - clamp.omittedChars;
  const omitted =
    clamp.totalSections > 0
      ? `${clamp.omittedSections} of ${clamp.totalSections} older sections (${clamp.omittedChars} chars) are NOT in this prompt`
      : `${clamp.omittedChars} chars of heading-less text are NOT in this prompt`;
  return (
    `_${scopeLabel}: kept the newest ${keptChars} of ${clamp.totalChars} chars within the ${maxLength}-char inline memory budget, so ${omitted}._ ` +
    `The newest entries are always kept; read the omitted ones with fn_memory_search, then fn_memory_get._`
  );
}

function isPathTraversal(path: string): boolean {
  return path.split(/[\\/]+/).includes("..");
}

function resolveValidatedMarkdownPath(
  rawPath: string,
  rootDir: string,
  agentId: string,
  fieldLabel: string,
): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.length > MAX_INSTRUCTIONS_PATH_LENGTH) {
    log.warn(
      `${fieldLabel} too long for agent ${agentId} (${trimmed.length} > ${MAX_INSTRUCTIONS_PATH_LENGTH})`,
    );
    return null;
  }

  if (!trimmed.toLowerCase().endsWith(".md")) {
    log.warn(`${fieldLabel} must end in .md for agent ${agentId}: ${trimmed}`);
    return null;
  }

  if (isAbsolute(trimmed)) {
    log.warn(`${fieldLabel} must be project-relative for agent ${agentId}: ${trimmed}`);
    return null;
  }

  const normalized = normalize(trimmed);
  if (isPathTraversal(normalized)) {
    log.warn(`${fieldLabel} traversal is not allowed for agent ${agentId}: ${trimmed}`);
    return null;
  }

  const resolvedPath = resolve(rootDir, normalized);
  const rel = relative(rootDir, resolvedPath);
  if (!rel || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
    log.warn(`${fieldLabel} escapes project root for agent ${agentId}: ${trimmed}`);
    return null;
  }

  return resolvedPath;
}

function resolveValidatedInstructionsPath(rawPath: string, rootDir: string, agentId: string): string | null {
  return resolveValidatedMarkdownPath(rawPath, rootDir, agentId, "instructionsPath");
}

/**
 * Load a per-agent heartbeat procedure markdown file. Returns the file
 * contents (trimmed/clamped to MAX_INSTRUCTIONS_TEXT_LENGTH), or null if no
 * path is configured, the path is invalid, or the file is unreadable. Caller
 * substitutes a default constant on null.
 */
export async function resolveAgentHeartbeatProcedure(
  agent: Agent | null | undefined,
  rootDir: string,
): Promise<string | null> {
  const rawPath = agent?.heartbeatProcedurePath?.trim();
  if (!agent || !rawPath) {
    return null;
  }
  const filePath = resolveValidatedMarkdownPath(rawPath, rootDir, agent.id, "heartbeatProcedurePath");
  if (!filePath) {
    return null;
  }
  try {
    const content = await readFile(filePath, "utf-8");
    const normalized = trimAndClamp(
      content,
      MAX_INSTRUCTIONS_TEXT_LENGTH,
      "heartbeat procedure file content",
      agent.id,
    );
    return normalized || null;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      log.warn(`Heartbeat procedure file not found for agent ${agent.id}: ${filePath}`);
    } else {
      log.warn(`Failed to read heartbeat procedure file for agent ${agent.id}: ${filePath} (${code})`);
    }
    return null;
  }
}

/**
 * Write the default heartbeat procedure file at `pathRel` (project-relative)
 * if it doesn't already exist. Idempotent: leaves an existing file untouched
 * so operators can edit the procedure without losing their changes on the
 * next upgrade run. Returns the absolute path that was ensured (or null if
 * the path is invalid).
 *
 * The default content is supplied by the caller — kept as a parameter rather
 * than imported from agent-heartbeat.ts to avoid a circular dependency
 * (agent-heartbeat.ts already imports from this module).
 */
export async function ensureDefaultHeartbeatProcedureFile(
  rootDir: string,
  procedurePathRel: string,
  defaultContent: string,
): Promise<string | null> {
  // Reuse the same path validation as the per-agent loader so we never write
  // outside the project root.
  const filePath = resolveValidatedMarkdownPath(procedurePathRel, rootDir, "system", "heartbeatProcedurePath");
  if (!filePath) {
    return null;
  }
  try {
    await access(filePath, fsConstants.F_OK);
    return filePath; // Already exists — preserve operator edits.
  } catch {
    // Falls through to write below.
  }
  try {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, defaultContent, "utf-8");
    log.log(`Seeded default heartbeat procedure file at ${filePath}`);
    return filePath;
  } catch (err: unknown) {
    log.warn(`Failed to seed default heartbeat procedure file at ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function getTrendLabel(trend: AgentRatingSummary["trend"]): string {
  switch (trend) {
    case "improving":
      return "📈 improving";
    case "declining":
      return "📉 declining";
    case "stable":
      return "➡️ stable";
    case "insufficient-data":
    default:
      return "❓ insufficient-data";
  }
}

function formatSoulSection(
  soul: string,
  agentId: string,
): { text: string; report: InstructionClampReport } {
  const raw = soul.trim();
  if (!raw) {
    return { text: "", report: { state: "empty", maxChars: MAX_SOUL_LENGTH } };
  }
  const trimmed = trimAndClamp(soul, MAX_SOUL_LENGTH, "soul", agentId);
  if (!trimmed) {
    return { text: "", report: { state: "empty", maxChars: MAX_SOUL_LENGTH } };
  }
  /*
  FNXC:IdentitySnapshotPerObject 2026-12-13-23:50 (RUFU-1218):
  The soul clamp measurement is taken HERE, at the clamp site, from the same computation that produced
  the render — never a second read or a slice-length guess — so the snapshot's soul line can state the
  rendered/source/overflow truth instead of the raw field length.
  */
  const clamped = trimmed.length < raw.length;
  return {
    text: `## Soul\n\n${trimmed}`,
    report: {
      state: clamped ? "clamped" : "loaded",
      sourceChars: raw.length,
      renderedChars: trimmed.length,
      clampedChars: raw.length - trimmed.length,
      maxChars: MAX_SOUL_LENGTH,
      renderedHash: shortContentHash(trimmed),
    },
  };
}

function memoryWorkspaceDisplayPath(agentId: string): string {
  const safeAgentId = agentId.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
  return `.fusion/agent-memory/${safeAgentId}/MEMORY.md`;
}

/**
 * Renders the DECLARED SOURCE of the `## Agent Memory` section: the agent's inline `memory` field
 * (operator/agent-editable, clamped to MAX_MEMORY_LENGTH) plus the long-term memory file, per the
 * inclusion mode. Every mode emits its own heading or returns "" — the section-source invariant
 * (RUFU-597) means whatever bytes land here are presented verbatim under that heading, so text
 * that was written INTO these sources (by an identity edit or a consolidation rewrite) renders as
 * memory with no further cap than the clamp below.
 */
async function formatMemorySection(
  memory: string,
  workspaceMemory: string,
  agentId: string,
  rootDir: string,
  inclusionMode: AgentMemoryInclusionMode,
  memoryCapChars?: number,
): Promise<string> {
  if (inclusionMode === "off") {
    return "";
  }

  if (inclusionMode === "index") {
    const indexBody = await buildMemoryIndex({ rootDir, agentId });
    return [
      "## Agent Memory",
      "",
      "Memory is provided in index mode. Use fn_memory_search first, then fn_memory_get for relevant files/lines.",
      buildMemoryPreSteeringNudge("index"),
      ...(indexBody ? ["", indexBody] : []),
    ].join("\n");
  }

  const inlineTrimmed = trimAndClamp(memory, MAX_MEMORY_LENGTH, "memory", agentId);
  const workspaceTrimmed = trimAndClamp(workspaceMemory, MAX_MEMORY_LENGTH, "workspace memory", agentId);
  if (!inlineTrimmed && !workspaceTrimmed) {
    return "";
  }

  /*
  FNXC:MemoryInlineClamp 2026-11-21-06:49 (RUFU-824):
  The newest-kept clamp is computed HERE, above branch selection, so every render path reads the same
  {@link MemoryClampResult} objects: the capped bounded-index branch's heading input, the two `log.warn`
  telemetry sites, and the full-render body. Each clamp runs at most once per call.

  Which 50,000 characters reach the bounded index is the contract this note owns. `trimAndClamp` above is
  a HEAD slice, so feeding its output to `buildMemoryHeadingIndex` enumerated only the oldest headings of
  a file over the inline budget — measured on a 68,905-char / 220-section workspace file at
  `memoryCapChars: 4_000`: 160 headings "Lesson 001"…"Lesson 160", and `fn_memory_append` (which writes at
  the END) had never once appeared in the list its own author would read. That is RUFU-443's recency
  inversion one layer up: the index is a retrieval menu (it quotes `## ` titles so the agent can decide
  WHAT to search for), so an oldest-first enumeration answers "what did I learn recently?" with a false
  negative. Feeding `workspaceClamp.text` makes the menu describe the part of the file the agent just wrote.

  Scope of that fix, stated precisely, because two truncation layers exist and only one moved:
  - Layer 1 (changed here): which 50,000 chars feed the index — now the newest-kept window.
  - Layer 2 (UNCHANGED by decision): `buildMemoryHeadingIndex` emits headings in source order and then
    front-clamps its own assembly to `maxBytes`, so inside the newest window a small cap shows the
    OLDEST headings OF THAT WINDOW. Pinned by the layer-2 case in `agent-instructions.test.ts`; flipping
    it would flip the project-memory index below and the helper's own unit tests at the same time.
  Consequence for a pathological source whose single newest section is itself over 50,000 chars: the
  clamp keeps that section's TAIL, which contains no `## ` line at all, so the index renders the helper's
  `(no headings; use fn_memory_search / fn_memory_get to read)` line and lists no title. No 50,000-char
  window that honours recency can hold a heading for that shape, so "no headings, search" is the honest
  answer rather than a stale title for the oldest section.

  Originally deferred here ("the capped branch's INLINE slice … is still a front-cut … filed as
  separate follow-up work"); that residual is CLOSED by RUFU-1142 — the inline slice is now a
  newest-keeping byte cut with its own omission notice (see the `FNXC:CappedInlineRecency` block at
  the changed line below). What stays unchanged from this note: the two truncation layers and the
  layer-2 shape described above.

  Cost: the capped path pays one `parseMemoryFile` per oversized source, and that parse runs over the
  WHOLE trimmed source, never over a budget-sized slice: the clamp's first guard is a length guard on
  its INPUT, so nothing above MAX_MEMORY_LENGTH characters is skipped and nothing at or under it parses
  at all. What the clamp bounds is its OUTPUT (≤ MAX_MEMORY_LENGTH characters), and that output is what
  feeds `buildMemoryHeadingIndex`, so the #3620 bound survives for the index's own heading scan and for
  the rendered size — it never described the clamp's parse. `agent-memory-parse-work.test.ts` measures
  the counts and the parsed lengths as behavior; the numbers and the decision are in the block below.

  FNXC:CappedMemoryParseWork 2026-11-29-05:21 (RUFU-1143):
  Requirement change, replacing the clause this paragraph used to end with - the one asserting that the
  #3620 bound `workspaceTrimmed` used to provide had survived the hoist untouched. Read as a claim about
  work volume, that clause was false. Two independent pre-merge reviews of RUFU-824 measured it and
  filed it as a non-blocking note under an APPROVE verdict, so no REVISE could reach it and this card is
  the correction. The four facts, stated identically in the clamp's own JSDoc and in the #3620 block
  below:
  the render is at most MAX_MEMORY_LENGTH chars; the clamp parses the whole trimmed source when that
  source exceeds the budget and never parses within it; this branch paid ZERO parses before the hoist
  above (the clamp calls sat below this branch's `return`) and pays one per oversized source after it;
  and `resolveAgentInstructionPartsWithRatings` builds this section twice per call when the caller
  passes an agent store — both production chat call sites do, and the count is one without one — so one
  oversized source costs TWO parses per chat turn.
  Decision: ACCEPTED, with figures. Measured here (min of 3 repeats): 0.4 ms per parse at the 68K-char
  production shape, 32.9 ms at 7.23 MB / 15,986 sections, 2.11-2.20x at 2x input — about 3x the
  whole-file read plus `.trim()` this turn already performs inside both builds, which measured
  2.0-3.06x, so this is a constant factor on work the turn already does and not a new asymptotic pass.
  It also puts the chat lane at parity with the engine lanes, which have paid this parse since RUFU-443.
  Rejected alternatives: head-slicing the index input would re-invert the recency this note exists to
  fix, and a raw `"## "` offset scan would re-derive heading parsing and edit RUFU-279's consolidation
  module. Revisit when added work per chat turn reaches 200 ms or growth exceeds ~2.5x at 2x input.
  */
  const inlineClamp = clampMemoryKeepingNewest(memory.trim(), MAX_MEMORY_LENGTH);
  const workspaceClamp = clampMemoryKeepingNewest(workspaceMemory.trim(), MAX_MEMORY_LENGTH);

  /*
  FNXC:ChatContextBudget 2026-08-20-11:56:
  User requirement: agent chat must work on models with a 64K context window.
  The per-agent workspace MEMORY.md can grow past 800K chars (the 50K MAX_MEMORY_LENGTH
  clamp alone is ~14K tokens), which made the chat static context floor exceed the
  128K model window's 80% compaction threshold and dead-end every send with
  ChatContextOverflowError (nothing left for pi compaction to compress). When a
  chat-path budget is set and the combined inline+workspace memory exceeds it, render
  a bounded heading index instead of the full bodies. The full content stays reachable
  via fn_memory_search / fn_memory_get (both the inline memory — synced to the
  workspace file — and the daily/dream files are indexed by the memory backend).
  Engine lanes (triage/executor/reviewer/merger/heartbeat) pass no cap and keep the
  full-mode behavior unchanged.
  */
  if (memoryCapChars != null) {
    const combinedChars = `${inlineTrimmed}\n\n${workspaceTrimmed}`.trim().length;
    if (combinedChars > memoryCapChars) {
      const lines = [
        "## Agent Memory",
        "",
        `Agent memory exceeds this session's ${memoryCapChars}-char context budget, so only a bounded index is inlined. Use fn_memory_search first, then fn_memory_get for the relevant entries, instead of assuming the memory content is present in the prompt.`,
        "",
      ];
      if (workspaceTrimmed) {
        /*
        FNXC:ChatContextBudget 2026-09-16-15:45 (#3620 review — coderabbit):
        The index parses its input in full before the output byte clamp, so feeding the raw
        workspace file let an 800K-char MEMORY.md grow heading parsing and allocation with the
        whole file on every bounded-context prompt. The index therefore parses at most what the clamp
        emits (≤ MAX_MEMORY_LENGTH chars, exactly as `workspaceTrimmed` did), and the full file stays
        reachable through the memory tools.

        FNXC:MemoryInlineClamp 2026-11-21-06:49 (RUFU-824): the input is now the NEWEST-kept window
        rather than the head slice, so the enumerated headings are recent. Which branch renders, the
        `combinedChars` selection input, the 3:1 maxBytes/inline split and the inline byte slice are
        all unchanged — see the hoisted-clamp note above for the two-layer contract and its costs.
        The branch's own "exceeds this session's …-char context budget" sentence stays the only
        notice here: this branch renders no clamp notice.

        FNXC:CappedMemoryParseWork 2026-11-29-05:21 (RUFU-1143):
        Scope of the sentence above, narrowed because it had been read as more than it is: it bounds
        THIS call's input and nothing else. This branch also pays the clamp's own `parseMemoryFile`,
        whose input is the WHOLE trimmed source whenever that source exceeds MAX_MEMORY_LENGTH (never
        at or under it), and which this branch did not pay at all before the hoist — until RUFU-824 the
        two clamp calls sat below this branch's `return`, so a capped prompt parsed zero times.
        Measured and ACCEPTED cost: 0.4 ms per parse at the 68K-char production shape, 32.9 ms at
        7.23 MB / 15,986 sections, 2.11-2.20x at 2x input, and TWICE per chat turn because
        `resolveAgentInstructionPartsWithRatings` builds this section twice per call when an agent
        store is passed (both production chat call sites pass one). The rendered size stays
        ≤ MAX_MEMORY_LENGTH and the index's own heading scan stays bounded by it; only the work volume
        grew. The clamp's own JSDoc carries the reasons, the rejected alternatives and the revisit
        ceiling, and `agent-memory-parse-work.test.ts` measures both counts as behavior.
        */
        lines.push(
          buildMemoryHeadingIndex({
            sectionHeader: "## Agent Memory Index (use fn_memory_search / fn_memory_get to read)",
            displayPath: memoryWorkspaceDisplayPath(agentId),
            content: workspaceClamp.text,
            // When inline memory also needs a slice, split the budget 3:1; otherwise
            // the index may take the full budget.
            maxBytes: Math.max(256, Math.floor(memoryCapChars * (inlineTrimmed ? 0.75 : 1))),
          }),
        );
      }
      if (inlineTrimmed) {
        /*
        FNXC:ChatContextBudget 2026-09-16-12:40:
        Review finding: the inline slice compared Buffer.byteLength (bytes) against the budget but
        cut with .slice(0, budget) (code units) — for multi-byte text the check and the cut
        disagreed, and the fixed 25% share starved the inline memory when no heading index used
        the remaining 75%. The budget is enforced in BYTES, and the index/inline split only reserves
        the 3:1 ratio when both parts actually render.

        FNXC:CappedInlineRecency 2026-12-13-15:48 (RUFU-1142):
        The byte-side unit is now `keepNewestBytes` (beside `keepNewestChars`), the byte tail clamp
        this branch's byte budget needs: `clampUtf8` is a FRONT cut and `keepNewestChars` cuts in
        code units, so neither may be reused here (the byte-versus-char disagreement
        `FNXC:ChatContextBudget 2026-09-16-12:40` fixed would re-open, and a front cut drops the
        freshest content — the recency inversion RUFU-443/RUFU-824 exist to remove).

        The clamp INPUT is `inlineClamp.text` — the newest-kept, at-most-MAX_MEMORY_LENGTH-character
        window RUFU-824 hoisted above branch selection — NOT `inlineTrimmed`. `inlineTrimmed` is a
        HEAD slice whose tail is the character at the 50,000 mark rather than the newest content;
        feeding it to a tail clamp would silently re-drop exactly what this card restores, while
        `inlineClamp.text` preserves the #3620 bound that keeps heading parsing inside
        MAX_MEMORY_LENGTH characters.

        The floor is DERIVED, not literal: the inline share is
        `max(INLINE_SHARE_MIN_BYTES, floor(cap * ratio))` with
        INLINE_SHARE_MIN_BYTES = 256 (kept-content minimum) + 320 (notice ceiling) + 4 (the newline
        and the 3-byte ellipsis) = 580, and the kept budget subtracts the CEILING — never the
        notice's rendered length, which would tie the bound to digit counts and make the notice's
        own K figure circular. Bounds close by construction: block <= share, kept >= 256 when bytes
        were dropped, notice <= 320. Two disclosed costs: wherever bytes are dropped the kept slice
        gives up to 324 bytes (ceiling + overhead) that the old shape spent on text, and the block
        GROWS wherever the derived floor decides the share (the old shape's block was share + 3,
        its ellipsis appended outside the clamp, so 256 was never a block bound either).

        The notice reports BYTES ONLY — a byte cut does not respect `## ` section boundaries, so a
        section count would be a false figure. T is the byte length of the agent's trimmed inline
        memory as it holds it, so when the source also exceeded the MAX_MEMORY_LENGTH window, T
        counts the bytes that window dropped and D = T - K names the whole omission across both
        layers. Figures are measured from what this call rendered: one pass, no recompute loop.
        No server-side log.warn is added: the agent-visible notice is the surface, and the
        telemetry shape is not this card's subject.
        */
        const inlineBudget = Math.max(INLINE_SHARE_MIN_BYTES, Math.floor(memoryCapChars * (workspaceTrimmed ? 0.25 : 1)));
        const inlineSource = inlineClamp.text;
        const sourceBytes = Buffer.byteLength(inlineSource, "utf8");
        if (sourceBytes <= inlineBudget) {
          // Nothing was dropped, so nothing may be claimed dropped: verbatim, no notice, no ellipsis.
          lines.push(inlineSource);
        } else {
          const keptBudget = inlineBudget - INLINE_BLOCK_OVERHEAD_BYTES - INLINE_OMISSION_NOTICE_MAX_BYTES;
          const kept = keepNewestBytes(inlineSource, keptBudget);
          const keptBytes = Buffer.byteLength(kept, "utf8");
          const totalBytes = Buffer.byteLength(memory.trim(), "utf8");
          lines.push(
            `_Inline agent memory: kept the newest ${keptBytes} of ${totalBytes} bytes in this session's ${inlineBudget}-byte inline share of the ${memoryCapChars}-char memory budget, so the older ${totalBytes - keptBytes} bytes are NOT in this prompt._ ` +
              `The newest entries are always kept; read the omitted ones with fn_memory_search, then fn_memory_get.` +
              `\n…${kept}`,
          );
        }
      }
      return lines.join("\n");
    }
  }

  /*
  FNXC:MemoryInlineClamp 2026-10-29-12:55 (RUFU-443):
  The newest-keeping clamp replaced `trimAndClamp`'s head slice, which had inverted recency: because
  `fn_memory_append` writes at the END of a long-term memory file, the freshest lesson was the first
  thing dropped, silently.

  FNXC:MemoryInlineClamp 2026-11-21-06:49 (RUFU-824):
  This is no longer the ONLY place the clamp is consumed — the clamps are hoisted above branch
  selection (see the note there) so the `memoryCapChars` bounded-index branch enumerates recent
  headings too. What stays exactly as RUFU-443 left it: the `inlineTrimmed` / `workspaceTrimmed`
  head-slice pre-clamp remains the emptiness guard and the `combinedChars` branch-selection input, so
  WHICH branch renders is byte-identical.

  FNXC:CappedInlineRecency 2026-12-13-15:48 (RUFU-1142): the clause this note used to end with —
  "the capped branch still renders no clamp notice because its own budget sentence already
  self-announces" — described the index half only. The capped branch now renders its OWN byte-side
  omission notice for the inline slice (see the `FNXC:CappedInlineRecency` block at the changed
  line); the full-render clamp notices below remain full-render-only, and the capped branch's budget
  sentence still self-announces the index half.
  */
  /*
  FNXC:MemoryInlineClamp 2026-11-21-06:49 (RUFU-824):
  Both warn lines used to print `MAX_MEMORY_LENGTH` as the retained figure, but whole `## ` sections are
  kept and never split, so the render lands short of the budget whenever the next-oldest section does not
  fit — the log therefore overstated what survived. The leading number is now the RETAINED count and the
  budget is stated as its own number, mirroring `formatMemoryClampNotice` word for word so the server
  telemetry and the agent-visible notice can never disagree about the same clamp. `omitted ... sections`
  keeps its existing shape; `agent-memory-clamp-telemetry.test.ts` pins the parity.
  */
  if (inlineClamp.omittedChars > 0) {
    log.warn(
      `memory newest-kept clamp for agent ${agentId}: inline memory kept the newest ${inlineClamp.totalChars - inlineClamp.omittedChars} of ` +
        `${inlineClamp.totalChars} chars within the ${MAX_MEMORY_LENGTH}-char inline memory budget, ` +
        `omitted ${inlineClamp.omittedSections}/${inlineClamp.totalSections} sections (${inlineClamp.omittedChars} chars)`,
    );
  }
  if (workspaceClamp.omittedChars > 0) {
    log.warn(
      `memory newest-kept clamp for agent ${agentId}: workspace memory kept the newest ${workspaceClamp.totalChars - workspaceClamp.omittedChars} of ` +
        `${workspaceClamp.totalChars} chars within the ${MAX_MEMORY_LENGTH}-char inline memory budget, ` +
        `omitted ${workspaceClamp.omittedSections}/${workspaceClamp.totalSections} sections (${workspaceClamp.omittedChars} chars)`,
    );
  }

  const lines = [
    "## Agent Memory",
    "",
    "This is memory for this agent only. Keep it separate from workspace Project Memory; use it for durable preferences, operating habits, and context that should follow this agent across tasks.",
    "Additional daily/dream files under .fusion/agent-memory/{agentId}/ are searchable with fn_memory_search.",
    buildMemoryPreSteeringNudge("full"),
    "",
  ];

  if (inlineClamp.text) {
    if (inlineClamp.omittedChars > 0) {
      lines.push(formatMemoryClampNotice("Inline agent memory", inlineClamp, MAX_MEMORY_LENGTH), "");
    }
    lines.push(inlineClamp.text);
  }

  if (workspaceClamp.text) {
    if (!inlineClamp.text) {
      lines.push(`_Source: ${memoryWorkspaceDisplayPath(agentId)}_`, "");
    } else {
      lines.push("", "### Long-term Workspace Memory", "");
    }
    if (workspaceClamp.omittedChars > 0) {
      lines.push(formatMemoryClampNotice("Workspace memory", workspaceClamp, MAX_MEMORY_LENGTH), "");
    }
    lines.push(workspaceClamp.text);
  }

  return lines.join("\n");
}

function formatPerformanceFeedbackSection(ratingSummary: AgentRatingSummary): string {
  const lines: string[] = [
    "## Performance Feedback",
    "",
    `- Average score: ${ratingSummary.averageScore.toFixed(1)}`,
    `- Trend: ${getTrendLabel(ratingSummary.trend)}`,
  ];

  const categoryEntries = Object.entries(ratingSummary.categoryAverages);
  if (categoryEntries.length > 0) {
    lines.push("- Category breakdown:");
    for (const [category, average] of categoryEntries.sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`  - ${category}: ${average.toFixed(1)}`);
    }
  }

  const recentComments = ratingSummary.recentRatings
    .filter((rating) => typeof rating.comment === "string" && rating.comment.trim().length > 0)
    .slice(0, 3);

  if (recentComments.length > 0) {
    lines.push("- Recent feedback:");
    for (const rating of recentComments) {
      lines.push(`  - "${rating.comment?.trim()}" (score: ${rating.score.toFixed(1)})`);
    }
  }

  return lines.join("\n");
}

/**
 * An agent's prompt contributions split by volatility, so a lane can keep the config-time half in
 * its serialized system prompt and send the runtime-mutable half with the request.
 *
 * FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267):
 * `resolveAgentInstructions` used to return one string that mixed an operator-editable instruction
 * file with memory bodies and the rating-summary block, and every lane concatenated that string into
 * its system prompt. The memory and rating halves mutate while the agent config does not, so the
 * whole serialized prompt diverged on every request. The parts API keeps the same bytes and the same
 * relative order — it only names which half is which, which is what a lane needs to satisfy the
 * byte-identity requirement without dropping content.
 */
export interface AgentInstructionParts {
  /** Instructions text/file plus soul — changes only when the agent configuration is edited. */
  configTime: string;
  /** Formatted memory section (bodies or bounded heading index) — volatile, request tail. */
  memorySection: string;
  /** Rating-summary performance-feedback block — volatile, request tail. */
  performanceFeedback: string;
  /*
  FNXC:IdentitySnapshotPerObject 2026-12-13-23:50 (RUFU-1218):
  Additive metadata: the per-object clamp measurements of THIS call's render. Lanes that build a
  serialized system prompt must ignore it (RUFU-267); only the per-tick Identity Snapshot renderer
  consumes it. Absent on the empty-parts early returns.
  */
  clampInventory?: AgentInstructionClampInventory;
}

/**
 * Resolve an agent's prompt contributions, partitioned by volatility.
 *
 * @param agent - The agent record (may contain instructionsText, instructionsPath and soul)
 * @param rootDir - Project root directory for resolving relative paths
 * @param ratingSummary - Optional rating summary for the performance-feedback block
 * @param inclusionMode - Memory inclusion mode resolved from settings/agent overrides
 * @param memoryCapChars - Optional per-section memory budget; oversized memory becomes an index
 */
export async function resolveAgentInstructionParts(
  agent: Agent | null | undefined,
  rootDir: string,
  ratingSummary?: AgentRatingSummary,
  inclusionMode: AgentMemoryInclusionMode = "full",
  memoryCapChars?: number,
): Promise<AgentInstructionParts> {
  if (!agent) return { configTime: "", memorySection: "", performanceFeedback: "" };

  const parts: string[] = [];
  /*
  FNXC:IdentitySnapshotPerObject 2026-12-13-23:50 (RUFU-1218):
  One measurement per clamp subject, initialized to honest state-only defaults and overwritten at each
  clamp site below. The memory object is deliberately NOT part of this inventory: its render-truth claim
  belongs to RUFU-876 (never landed) and re-deriving it here would write the memory claim twice.
  */
  const clampInventory: AgentInstructionClampInventory = {
    instructionsText: { state: "unset", maxChars: MAX_INSTRUCTIONS_TEXT_LENGTH },
    instructionsFile: { state: "unset", maxChars: MAX_INSTRUCTIONS_TEXT_LENGTH },
    performanceFeedback: { state: "unset" },
    soul: { state: "unset", maxChars: MAX_SOUL_LENGTH },
  };

  // Inline instructions take first position
  if (agent.instructionsText?.trim()) {
    const inlineRaw = agent.instructionsText.trim();
    const inline = trimAndClamp(
      agent.instructionsText,
      MAX_INSTRUCTIONS_TEXT_LENGTH,
      "instructionsText",
      agent.id,
    );
    clampInventory.instructionsText = {
      state: inline.length < inlineRaw.length ? "clamped" : "loaded",
      sourceChars: inlineRaw.length,
      renderedChars: inline.length,
      clampedChars: inlineRaw.length - inline.length,
      maxChars: MAX_INSTRUCTIONS_TEXT_LENGTH,
      renderedHash: inline ? shortContentHash(inline) : undefined,
    };
    if (inline) {
      parts.push(inline);
    }
  } else if (agent.instructionsText !== undefined && agent.instructionsText !== null) {
    // Configured but whitespace-only: an honest `empty` state, never a character count.
    clampInventory.instructionsText = { state: "empty", maxChars: MAX_INSTRUCTIONS_TEXT_LENGTH };
  }

  // File-based instructions appended after inline text
  if (agent.instructionsPath?.trim()) {
    const filePath = resolveValidatedInstructionsPath(agent.instructionsPath, rootDir, agent.id);

    if (!filePath) {
      // Validation refused the path (absolute/traversal/outside root/too long/not .md).
      clampInventory.instructionsFile = { state: "rejected", maxChars: MAX_INSTRUCTIONS_TEXT_LENGTH };
    } else {
      try {
        const content = await readFile(filePath, "utf-8");
        const trimmedContent = content.trim();
        if (!trimmedContent) {
          clampInventory.instructionsFile = { state: "empty", maxChars: MAX_INSTRUCTIONS_TEXT_LENGTH };
        } else {
          const normalizedContent = trimAndClamp(
            content,
            MAX_INSTRUCTIONS_TEXT_LENGTH,
            "instructions file content",
            agent.id,
          );
          clampInventory.instructionsFile = {
            state: normalizedContent.length < trimmedContent.length ? "clamped" : "loaded",
            sourceChars: trimmedContent.length,
            renderedChars: normalizedContent.length,
            clampedChars: trimmedContent.length - normalizedContent.length,
            maxChars: MAX_INSTRUCTIONS_TEXT_LENGTH,
            renderedHash: normalizedContent ? shortContentHash(normalizedContent) : undefined,
          };
          if (normalizedContent) {
            parts.push(normalizedContent);
          }
        }
      } catch (err: unknown) {
        // Graceful fallback: file doesn't exist or is unreadable
        // Log a warning but don't throw — instructionsText is still used
        const code = (err as NodeJS.ErrnoException).code;
        clampInventory.instructionsFile = {
          state: code === "ENOENT" ? "absent" : "unreadable",
          maxChars: MAX_INSTRUCTIONS_TEXT_LENGTH,
        };
        if (code === "ENOENT") {
          log.warn(`Instructions file not found for agent ${agent.id}: ${filePath}`);
        } else {
          log.warn(`Failed to read instructions file for agent ${agent.id}: ${filePath} (${code})`);
        }
      }
    }
  }

  // Soul/personality section (after instructions, before memory/performance feedback)
  if (agent.soul?.trim()) {
    const soulResult = formatSoulSection(agent.soul, agent.id);
    clampInventory.soul = soulResult.report;
    if (soulResult.text) {
      parts.push(soulResult.text);
    }
  } else if (agent.soul !== undefined && agent.soul !== null) {
    // Configured but whitespace-only: honest `empty`, matching the pre-inventory snapshot state.
    clampInventory.soul = { state: "empty", maxChars: MAX_SOUL_LENGTH };
  }

  const configTime = parts.join("\n\n");

  const workspaceMemory = await readAgentMemoryWorkspaceLongTerm(rootDir, agent.id);
  const memorySection = await formatMemorySection(
    agent.memory ?? "",
    workspaceMemory,
    agent.id,
    rootDir,
    inclusionMode,
    memoryCapChars,
  );

  const performanceFeedback =
    ratingSummary && ratingSummary.totalRatings > 0
      ? formatPerformanceFeedbackSection(ratingSummary)
      : "";

  clampInventory.performanceFeedback = performanceFeedback
    ? {
        state: "loaded",
        renderedChars: performanceFeedback.length,
        renderedHash: shortContentHash(performanceFeedback),
      }
    : { state: "unset" };

  return { configTime, memorySection, performanceFeedback, clampInventory };
}

/**
 * Resolve custom instructions for an agent by combining inline text and/or
 * file-based instructions.
 *
 * FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267): this collapsed form still mixes config-time
 * and runtime-mutable halves, so it must NOT be handed to a system-prompt slot — lanes that build a
 * serialized system prompt use {@link resolveAgentInstructionParts} and route `memorySection` /
 * `performanceFeedback` through `buildRequestVolatileContext()`. It stays collapsed for the callers
 * that never touch a system prompt (and is byte-identical to the pre-split implementation).
 *
 * @param agent - The agent record (may contain instructionsText and instructionsPath)
 * @param rootDir - Project root directory for resolving relative paths
 * @returns Concatenated instructions string, or empty string if none
 */
export async function resolveAgentInstructions(
  agent: Agent | null | undefined,
  rootDir: string,
  ratingSummary?: AgentRatingSummary,
  inclusionMode: AgentMemoryInclusionMode = "full",
  memoryCapChars?: number,
): Promise<string> {
  const parts = await resolveAgentInstructionParts(agent, rootDir, ratingSummary, inclusionMode, memoryCapChars);
  return [parts.configTime, parts.memorySection, parts.performanceFeedback].filter((part) => part?.trim()).join("\n\n");
}

/**
 * Resolve agent instructions and include performance ratings when available.
 * Falls back gracefully to base instructions if ratings lookup fails.
 */
export async function resolveAgentInstructionsWithRatings(
  agent: Agent | null | undefined,
  rootDir: string,
  agentStore: AgentStore | undefined,
  inclusionMode: AgentMemoryInclusionMode = "full",
  memoryCapChars?: number,
): Promise<string> {
  if (!agent) {
    return "";
  }

  const parts = await resolveAgentInstructionPartsWithRatings(agent, rootDir, agentStore, inclusionMode, memoryCapChars);
  return [parts.configTime, parts.memorySection, parts.performanceFeedback].filter((part) => part?.trim()).join("\n\n");
}

/**
 * Volatility-partitioned form of {@link resolveAgentInstructionsWithRatings}: the rating summary is
 * fetched at runtime, so its block arrives separately from the agent's config-time instructions.
 */
export async function resolveAgentInstructionPartsWithRatings(
  agent: Agent | null | undefined,
  rootDir: string,
  agentStore: AgentStore | undefined,
  inclusionMode: AgentMemoryInclusionMode = "full",
  memoryCapChars?: number,
): Promise<AgentInstructionParts> {
  if (!agent) {
    return { configTime: "", memorySection: "", performanceFeedback: "" };
  }

  const baseParts = await resolveAgentInstructionParts(agent, rootDir, undefined, inclusionMode, memoryCapChars);

  if (!agentStore || !agent.id) {
    return baseParts;
  }

  try {
    const ratingSummary = await agentStore.getRatingSummary(agent.id);
    return await resolveAgentInstructionParts(agent, rootDir, ratingSummary, inclusionMode, memoryCapChars);
  } catch {
    return baseParts;
  }
}

/**
 * Chat prompt split into the byte-stable system-prompt half and the request-tail half.
 *
 * FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267):
 * The chat lane rebuilt its system prompt before every turn and put the project memory body (or its
 * heading index) plus the per-turn `## Memory Recall` cue inside it, so consecutive turns of the same
 * chat agent shared no stable prefix at all. `systemPrompt` here holds only the chat base prompt,
 * the agent identity, the operator-language directive and the agent's config-time instructions; the
 * memory bodies, the rating summary, the project memory and the per-turn recall cue are returned as
 * `requestContext` for the caller to append to that turn's user message. Byte-identity per
 * (chat agent, configuration) is what makes the provider prefix cache cover the head again.
 */
export interface AgentChatPromptParts {
  /** Byte-stable chat system prompt — safe to reuse across turns and sessions of the same agent. */
  systemPrompt: string;
  /** Runtime-mutable context for this turn's request tail ("" when the turn has none). */
  requestContext: string;
}

export async function buildAgentChatPromptParts(options: {
  agent: Agent;
  rootDir: string;
  agentStore?: AgentStore;
  basePrompt: string;
  includeProjectMemory?: boolean;
  inclusionMode?: AgentMemoryInclusionMode;
  /**
   * Current-turn topic (last user message / room reply input) used for the B.2
   * per-turn proactive memory recall cue (RUFU-120). Optional — recall is a no-op
   * without it.
   */
  topic?: string;
  /**
   * FNXC:ChatContextBudget 2026-08-20-11:56:
   * Context budget (chars) for the memory sections of the chat system prompt.
   * Dashboard chat passes this so agent + project memory stay bounded on small
   * model windows (user requirement: chat must work on 64K-context models).
   * When a memory source exceeds the budget it is inlined as a heading index;
   * full content stays reachable via fn_memory_search / fn_memory_get.
   * Undefined (engine lanes) keeps the legacy full-injection behavior.
   */
  memoryCapChars?: number;
  /** Stable per-chat session id for the session-scoped recall cue dedup. */
  sessionId?: string;
  /**
   * FNXC:RUFU172ChatFocusLane 2026-08-31-19:41:
   * RUFU-172: the conversation's focus topic, when the caller has an honest one. It biases
   * the per-turn recall cue (a second topic-worded search that leads the merged cue); it is
   * never a corpus filter. Callers MUST gate it themselves (e.g. chat focus stays inert
   * unless `experimentalFeatures.chatFocus` is on) and pass it only when the session really
   * has a focus — the core resolves ""/"all"/"*"/whitespace to the whole-project path, but
   * an un-gated value would silently activate a lane the operator turned the flag off for.
   */
  focus?: string;
  /** Project settings for the recall enable/topK/memoryEnabled gates. */
  settings?: Partial<Settings>;
  /**
   * FNXC:StashReadAuth 2026-11-12-20:26 (RUFU-994):
   * The store behind the ONE Stash key resolver, forwarded to the per-turn recall core.
   * Chat used to hand this composer raw settings, so chat's recall queried Stash with the empty
   * schema-default key, took a 401, and produced no cue at all — indistinguishable from a project
   * with nothing stored. Absent → the same unauthenticated degradation, never a throw.
   */
  secretsReader?: StashSecretsReader;
}): Promise<AgentChatPromptParts> {
  const { agent, rootDir, agentStore, basePrompt, includeProjectMemory = false, inclusionMode = "full" } = options;

  const titleSuffix = agent.title?.trim() ? `, ${agent.title.trim()}` : "";
  const identitySection = `## Identity\n\nYou are ${agent.name}${titleSuffix} (agent ID: ${agent.id}, role: ${agent.role}).`;

  const instructionParts = [identitySection];

  /*
  FNXC:OperatorLanguage 2026-09-15-07:18:
  The dashboard chat manager rebuilds this prompt before every turn, so the operator-language
  directive rides the same live settings the chat budget uses: an operator who sets
  Settings → General → "Operator language" gets every agent-bound chat reply in that language
  from the next turn, with no restart. Placed before the agent's own (English) instructions so
  the identity block is followed by the prose rule the rest of the prompt must not contradict.
  Unset/"auto" injects nothing — the pre-feature prompt is byte-identical.
  */
  const operatorLanguageDirective = buildOperatorLanguageDirective(options.settings);
  if (operatorLanguageDirective) {
    instructionParts.push(operatorLanguageDirective);
  }

  const volatileParts: string[] = [];

  const resolvedParts = await resolveAgentInstructionPartsWithRatings(agent, rootDir, agentStore, inclusionMode, options.memoryCapChars);
  if (resolvedParts.configTime.trim()) {
    instructionParts.push(resolvedParts.configTime);
  }
  if (resolvedParts.memorySection.trim()) {
    volatileParts.push(resolvedParts.memorySection);
  }

  if (includeProjectMemory && inclusionMode !== "off") {
    try {
      const projectMemory = (await readProjectMemory(rootDir)).trim();
      if (projectMemory) {
        /*
        FNXC:ChatContextBudget 2026-08-20-11:56:
        The project long-term memory (.fusion/memory/MEMORY.md) had grown to ~230K chars
        (~65K tokens) and was inlined in full into every agent-bound chat system prompt —
        the dominant component of the static context floor that overflowed the 128K
        window's compaction threshold (ChatContextOverflowError dead-end). With a chat
        budget set, oversized project memory is inlined as a bounded heading index
        instead; the entries stay reachable via fn_memory_search / fn_memory_get. Without
        a budget (engine lanes) the legacy full injection is preserved.
        */
        if (options.memoryCapChars != null && projectMemory.length > options.memoryCapChars) {
          volatileParts.push(
            `## Project Memory\n\n` +
              buildMemoryHeadingIndex({
                sectionHeader: "## Project Memory Index (use fn_memory_search / fn_memory_get to read)",
                displayPath: ".fusion/memory/MEMORY.md",
                content: projectMemory,
                maxBytes: Math.max(512, options.memoryCapChars),
              }) +
              `\n_Project memory exceeds this session's ${options.memoryCapChars}-char context budget; the index above lists what is available. Read the relevant entries with fn_memory_search / fn_memory_get before answering from memory._`,
          );
        } else {
          volatileParts.push(`## Project Memory\n\n${projectMemory}`);
        }
      }
    } catch (error: unknown) {
      // Graceful fallback for chat/heartbeat: if project memory cannot be read,
      // continue with available identity + agent instructions.
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`Failed to read project memory for agent ${agent.id}: ${message}`);
    }
  }

  let recallSection = "";

  /*
  FNXC:PerTurnMemoryRecall 2026-08-19-01:05:
  RUFU-120 (B.2 LCM phase 2): per-turn proactive memory recall on the chat path. The
  dashboard chat manager evaluates this before EVERY turn, so a
  bounded, keyword-normalized recall for the current topic (2-3 terms, top-K=3, client-side
  score filter, session-scoped dedup, <=800-char cue under the pre-steering marker) keeps
  the agent focused across long chats — the once-per-session pre-steering nudge alone left
  later turns blind to recent memory. Recall is strictly additive: any failure here (or a
  silent-skip result) degrades to the previous prompt, never to a broken turn.

  FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267):
  This cue is derived from the current user message, so it changed on every turn and previously
  rewrote the serialized system prompt every time — the chat lane's measured prefix-cache miss.
  It is returned as `requestContext` for the caller to append to that turn's user message, which
  keeps the recall behaviour identical while the system prompt stays byte-identical turn to turn.
  */
  if (options.topic?.trim() && inclusionMode !== "off") {
    try {
      const recallCue = await buildPerTurnMemoryRecallCue({
        rootDir,
        topic: options.topic,
        settings: options.settings,
        sessionKey: `chat:${options.sessionId ?? "anonymous"}`,
        // RUFU-172: an already-gated focus biases ranking as lane T; undefined keeps today's
        // single-search whole-project cue byte-for-byte.
        focus: options.focus,
        // RUFU-994: resolve the Stash credential for this turn's recall (see option above).
        secretsReader: options.secretsReader,
      });
      if (recallCue) {
        recallSection = `## Memory Recall\n\n${recallCue}`;
      }
    } catch (error: unknown) {
      // Additive recall must never break prompt assembly — log and continue without the cue.
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`Per-turn memory recall failed for agent ${agent.id}: ${message}`);
    }
  }

  return {
    systemPrompt: buildSystemPromptWithInstructions(basePrompt, instructionParts.join("\n\n")),
    requestContext: buildRequestVolatileContext({
      memorySection: volatileParts.join("\n\n"),
      performanceFeedback: resolvedParts.performanceFeedback,
      memoryRecall: recallSection,
    }),
  };
}

/**
 * Build the chat prompt for an agent.
 *
 * FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267): deprecated collapsed form — it returns the
 * stable head and the per-turn volatile context as one string, which is only correct for callers that
 * send the whole result as the *request* content. Chat/dashboard lanes must call
 * {@link buildAgentChatPromptParts} so the volatile half stays out of the serialized system prompt;
 * the static prompt-volatility guard refuses this symbol in a system-prompt slot.
 */
export async function buildAgentChatPrompt(options: {
  agent: Agent;
  rootDir: string;
  agentStore?: AgentStore;
  basePrompt: string;
  includeProjectMemory?: boolean;
  inclusionMode?: AgentMemoryInclusionMode;
  topic?: string;
  memoryCapChars?: number;
  sessionId?: string;
  focus?: string;
  settings?: Partial<Settings>;
  /** RUFU-994: forwarded to {@link buildAgentChatPromptParts} for the per-turn recall credential. */
  secretsReader?: StashSecretsReader;
}): Promise<string> {
  const parts = await buildAgentChatPromptParts(options);
  return parts.requestContext
    ? `${parts.systemPrompt}\n\n${parts.requestContext}`
    : parts.systemPrompt;
}

/**
 * Append a custom instructions block to a base system prompt.
 * If instructions are empty, returns the base prompt unchanged.
 *
 * @param basePrompt - The original system prompt
 * @param instructions - Resolved instructions string
 * @returns System prompt with instructions appended (if any)
 */
export function buildSystemPromptWithInstructions(
  basePrompt: string,
  instructions: string,
): string {
  if (!instructions.trim()) return basePrompt;
  return `${basePrompt}\n\n## Custom Instructions\n\n${instructions}`;
}

export async function buildPluginPromptSection(
  surface: PluginPromptSurface,
  pluginRunner: PluginRunner | undefined,
): Promise<string> {
  if (!pluginRunner) {
    return "";
  }

  const contributions = await pluginRunner.getPromptContributionsForSurface(surface);
  if (contributions.length === 0) {
    return "";
  }

  const prependByPlugin = new Map<string, string[]>();
  const appendByPlugin = new Map<string, string[]>();

  for (const { pluginId, contribution } of contributions) {
    const target = contribution.position === "prepend" ? prependByPlugin : appendByPlugin;
    const existing = target.get(pluginId) ?? [];
    existing.push(contribution.content);
    target.set(pluginId, existing);
  }

  const toSections = (group: Map<string, string[]>): string[] => {
    return Array.from(group.entries()).map(([pluginId, contents]) => {
      return `## Plugin: ${pluginId}\n\n${contents.join("\n\n")}`;
    });
  };

  const sections = [...toSections(prependByPlugin), ...toSections(appendByPlugin)];

  log.log(`Applied ${contributions.length} prompt contributions for surface '${surface}'`);
  return sections.join("\n\n");
}
