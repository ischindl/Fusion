import { readFile } from "node:fs/promises";
import { join } from "node:path";

type BuildMemoryIndexInput = {
  rootDir: string;
  agentId: string;
  /** Override the total index byte budget (defaults to MAX_INDEX_BYTES). */
  maxBytes?: number;
};

type HeadingEntry = {
  heading: string;
  summary?: string;
};

/*
FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822):
The combined index byte budget is now exported. Upstream GEDA-1076 reported that an oversized
MEMORY.md was silently truncated: the index renderers dropped the tail of their own heading list
with a bare ellipsis and no count, so a capped prompt advertised a partial inventory as if it were
complete. The budget itself is unchanged (raising it is a forbidden disposition of RUFU-443/824/
1142); what changed is that every cut this module makes now names itself - kept vs total heading
counts, the named byte budget, the retrieval path, and the identity of the removed set - and that
the maintenance audit row can consume the SAME pure fit function, so the row and the render cannot
disagree (docs/memory-plugin-contract.md invariant 9).
*/
export const MAX_INDEX_BYTES = 800;

/**
 * UTF-8-safe byte clamp: never splits a multi-byte character.
 *
 * FNXC:ChatContextBudget 2026-09-16-12:40: Exported for the inline-memory slice in
 * agent-instructions.ts, which compared byteLength against a budget but sliced by code units —
 * the same clamp must serve both sites so byte budgets are enforced in bytes.
 */
export function clampUtf8(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  let out = "";
  for (const char of input) {
    if (Buffer.byteLength(out + char, "utf8") > maxBytes) break;
    out += char;
  }
  return out;
}

function parseHeadings(content: string): HeadingEntry[] {
  const lines = content.split(/\r?\n/);
  const entries: HeadingEntry[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim() ?? "";
    if (!line.startsWith("## ")) continue;

    const heading = line.slice(3).trim();
    if (!heading) continue;

    let summary: string | undefined;
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = (lines[j] ?? "").trim();
      if (!candidate) continue;
      if (candidate.startsWith("## ")) break;
      summary = candidate;
      break;
    }
    entries.push({ heading, summary });
  }

  return entries;
}

/**
 * The agentId sanitization the shipped index applies when deriving its per-agent path.
 *
 * FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822):
 * Exported so the maintenance pass can prove it measured the SAME render the prompt produces:
 * an agentId that sanitizes to a different directory must not carry combined-index counts for a
 * render it did not reproduce (see long-term-consolidation.ts's identity guard).
 */
export function sanitizeAgentMemoryId(agentId: string): string {
  return agentId.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
}

/**
 * One offered section of an index render: the fixed lines that always render (section header plus
 * display path) followed by one heading line per heading entry, in source order.
 *
 * FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822):
 * The fit function takes the LIST of offered sections plus one byte budget, not one file, because
 * `buildMemoryIndex` clamps the JOINED agent+project block against a single 800-byte budget while
 * `buildMemoryHeadingIndex` passes one section at a caller-supplied budget. A cut no per-file
 * measurement can see (one file's whole heading list vanishing under the combined clamp) is
 * therefore visible to the fit result.
 */
export type MemoryIndexSectionPlan = {
  sectionHeader: string;
  displayPath: string;
  /** Rendered before any heading line (section header, `- displayPath`, ...). */
  fixedLines: string[];
  /** One line per heading entry, in source order; never split or reordered by the fit. */
  headingLines: string[];
};

/** Per-offered-section omission counts derived from the fit that produced the render. */
export type MemoryIndexSectionFit = {
  sectionHeader: string;
  displayPath: string;
  totalHeadings: number;
  keptHeadings: number;
  omittedHeadings: number;
  /** True when the section offered headings and the combined clamp removed the whole list. */
  droppedEntirely: boolean;
};

/** The result of one index fit: the rendered text plus the omission truth behind it. */
export type MemoryIndexFitResult = {
  /** The rendered index: today's bytes when nothing is omitted, plus the announcement when not. */
  text: string;
  budgetBytes: number;
  /** True when the assembled index exceeded the budget and the render was cut to fit. */
  budgetHit: boolean;
  /** Per-offered-section counts, in offer order. */
  sections: MemoryIndexSectionFit[];
  /** Sections whose heading list was removed entirely by the clamp. */
  droppedSectionCount: number;
};

/*
FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822):
The two shipped shapes differ only in assembly, never in what the fit decides:
- file-sections (`buildMemoryIndex`): each section block ends with a newline, blocks join with a
  newline, the joined block is trimmed, and the over-budget output carries no trailing newline;
- heading-index (`buildMemoryHeadingIndex`): the single section's lines join with a trailing
  newline and the over-budget output keeps that trailing newline.
Both over-budget outputs place the standalone cut marker (the 3-byte ellipsis code point U+2026,
the same visual mark the bare clamp used) at the cut point, then the self-announcing notice.
*/
type MemoryIndexRenderShape = {
  trimAssembled: boolean;
  outputTrailingNewline: boolean;
};

const FILE_SECTION_SHAPE: MemoryIndexRenderShape = { trimAssembled: true, outputTrailingNewline: false };
const HEADING_INDEX_SHAPE: MemoryIndexRenderShape = { trimAssembled: false, outputTrailingNewline: true };

/**
 * Bytes reserved for everything the over-budget output emits besides kept content and notice
 * text: the standalone cut marker line (3-byte ellipsis + newline) and its separator newline.
 * Deliberately conservative by at most one byte per rendered block so the final output always
 * fits the declared budget exactly; the repair loop below proves it per render.
 */
const NOTICE_OVERHEAD_BYTES = 5;

/** Bound on the notice-reservation fixed point; digit widths stabilize in 1-2 attempts. */
const NOTICE_RESERVE_ATTEMPTS = 8;

function lineBytes(line: string): number {
  return Buffer.byteLength(line, "utf8") + 1; // the line plus its newline inside the block
}

function assembleWithinBudget(plans: MemoryIndexSectionPlan[], shape: MemoryIndexRenderShape): string {
  if (shape.trimAssembled) {
    return plans.map((plan) => `${[...plan.fixedLines, ...plan.headingLines].join("\n")}\n`).join("\n").trim();
  }
  // Single-section heading-index shape: lines joined with a trailing newline, exactly as before.
  const plan = plans[0];
  if (!plan) return "";
  return `${[...plan.fixedLines, ...plan.headingLines].join("\n")}\n`;
}

/**
 * Greedy newest-window fit over the offered heading lines, keeping a CONTIGUOUS PREFIX of the
 * ordered heading list (the same end the existing front byte clamp keeps - the fit describes the
 * existing cut, it never moves it).
 *
 * Per-heading byte-length prefix sums make the kept count a search, not a re-render per candidate,
 * so a 16k-heading file is not re-rendered while the budget is probed. Pure and deterministic: no
 * clock, no randomness, no I/O, so repeated prompt builds stay byte-stable.
 */
function computeKeptHeadingCounts(plans: MemoryIndexSectionPlan[], contentBudget: number): { keptCounts: number[]; renderedCount: number } {
  const keptCounts: number[] = [];
  let running = 0;
  let renderedCount = 0;
  let stopped = false;
  for (const plan of plans) {
    if (stopped) {
      keptCounts.push(0);
      continue;
    }
    const fixedBytes = plan.fixedLines.reduce((sum, line) => sum + lineBytes(line), 0);
    if (running + fixedBytes > contentBudget) {
      // The fixed lines themselves do not fit: this section and every later one renders nothing.
      stopped = true;
      keptCounts.push(0);
      continue;
    }
    running += fixedBytes;
    renderedCount = keptCounts.length + 1;
    let count = 0;
    for (const line of plan.headingLines) {
      const cost = lineBytes(line);
      if (running + cost > contentBudget) {
        // One cut point, as in the existing byte clamp: everything after it is dropped.
        stopped = true;
        break;
      }
      running += cost;
      count += 1;
    }
    keptCounts.push(count);
  }
  return { keptCounts, renderedCount };
}

function buildSectionFits(plans: MemoryIndexSectionPlan[], keptCounts: number[]): MemoryIndexSectionFit[] {
  return plans.map((plan, index) => {
    const keptHeadings = keptCounts[index] ?? 0;
    const totalHeadings = plan.headingLines.length;
    return {
      sectionHeader: plan.sectionHeader,
      displayPath: plan.displayPath,
      totalHeadings,
      keptHeadings,
      omittedHeadings: totalHeadings - keptHeadings,
      droppedEntirely: totalHeadings > 0 && keptHeadings === 0,
    };
  });
}

/**
 * The agent-visible announcement for one cut index render.
 *
 * FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822):
 * AC1 - an omission must never be silent. Every figure is read off the fit result that produced
 * the render (kept vs total heading counts, the named byte budget, the retrieval path), and the
 * removed set's identity is derived from the kept/total diff: the greedy keeps a contiguous
 * prefix, so the dropped end is the newest, stated as such; a non-contiguous kept set (a shape
 * this fit cannot currently produce) degrades to the count-only sentence instead of claiming an
 * end. When a whole offered section's heading list vanished, the notice says so and names the
 * display path - a path already visible in the rendered text, so nothing new is disclosed.
 * The sentence never hardcodes which end was dropped by a caller's content ordering: it is read
 * off `sectionsFit`, so RUFU-824's newest-window input survives untouched whatever it contains.
 *
 * The wording is deliberately compact: the notice competes with the heading list for the SAME
 * byte budget (RUFU-824's layer-2 pin renders at a 300-byte cap near the branch floor), so every
 * byte not carrying a required figure is a byte of memory structure the agent loses.
 */
function formatMemoryIndexOmissionNotice(sectionsFit: MemoryIndexSectionFit[], budgetBytes: number): string {
  const total = sectionsFit.reduce((sum, section) => sum + section.totalHeadings, 0);
  const kept = sectionsFit.reduce((sum, section) => sum + section.keptHeadings, 0);
  const omitted = total - kept;
  const dropped = sectionsFit.filter((section) => section.droppedEntirely);

  // Contiguous-prefix check: every fully-kept section precedes the first partial/empty one, and
  // nothing after it is kept. The greedy fit guarantees this; the check keeps the sentence honest
  // if a future caller ever offers a non-prefix-keeping shape.
  const contiguous = (() => {
    let seenGap = false;
    for (const section of sectionsFit) {
      if (section.omittedHeadings > 0) seenGap = true;
      else if (seenGap && section.keptHeadings > 0) return false;
    }
    return true;
  })();

  const removedPhrase =
    total === 0
      ? "no part of the index is listed"
      : contiguous
        ? `the newest ${omitted} are NOT listed`
        : `${omitted} of ${total} headings are NOT listed`;
  const droppedPhrase =
    dropped.length === 1
      ? ` The heading list of ${dropped[0]!.displayPath} was removed entirely.`
      : dropped.length > 1
        ? ` The heading lists of ${dropped.map((section) => section.displayPath).join(", ")} were removed entirely.`
        : "";

  return (
    `_Memory index: kept ${kept} of ${total} headings within the ${budgetBytes}-byte budget; ${removedPhrase}.${droppedPhrase} ` +
    `Read the rest with fn_memory_search, then fn_memory_get._`
  );
}

function assembleOverBudget(
  plans: MemoryIndexSectionPlan[],
  keptCounts: number[],
  renderedCount: number,
  notice: string,
  shape: MemoryIndexRenderShape,
): string {
  /*
   * The kept render reuses the within-budget assembly shape over the rendered plans (only the
   * leading sections whose fixed lines fit are rendered), so the kept bytes are byte-identical to
   * what the same sections would render when everything fits; only the cut marker and the notice
   * are added, inside the budget.
   */
  const renderedPlans = plans.slice(0, renderedCount).map((plan, index) => ({
    ...plan,
    headingLines: plan.headingLines.slice(0, keptCounts[index] ?? 0),
  }));
  const marker = "\u2026"; // U+2026, the same cut marker the bare clamp emitted
  if (shape.trimAssembled) {
    const body = renderedPlans
      .map((plan) => `${[...plan.fixedLines, ...plan.headingLines].join("\n")}\n`)
      .join("\n")
      .trim();
    return body ? `${body}\n${marker}\n${notice}` : `${marker}\n${notice}`;
  }
  const body = renderedPlans.length > 0 ? `${[...renderedPlans[0]!.fixedLines, ...renderedPlans[0]!.headingLines].join("\n")}\n` : "";
  return body ? `${body}${marker}\n${notice}\n` : `${marker}\n${notice}\n`;
}

/**
 * The pure index fit: renders the offered sections against one byte budget and reports, per
 * offered section, what was kept, what was omitted, and which heading lists vanished entirely.
 *
 * Contract:
 * - Within budget → today's bytes, byte-identical, and NO notice may ever fire.
 * - Over budget → the notice is reserved INSIDE the budget (the kept count is decided against the
 *   budget minus the notice's own bytes, resolved to a fixed point), so the final output fits the
 *   declared budget exactly and the notice is never the part that got cut.
 * - The kept set is a contiguous prefix of the offered heading order: the fit DESCRIBES the cut
 *   the shipped clamp made, it never moves it, reorders it, or changes which end is kept.
 * - Pure and deterministic: no clock, no randomness, no I/O, so repeated prompt builds stay
 *   byte-stable per role.
 */
export function fitMemoryIndex(
  plans: MemoryIndexSectionPlan[],
  budgetBytes: number,
  shape: MemoryIndexRenderShape = FILE_SECTION_SHAPE,
): MemoryIndexFitResult {
  const assembled = assembleWithinBudget(plans, shape);
  if (Buffer.byteLength(assembled, "utf8") <= budgetBytes) {
    return {
      text: assembled,
      budgetBytes,
      budgetHit: false,
      sections: plans.map((plan) => ({
        sectionHeader: plan.sectionHeader,
        displayPath: plan.displayPath,
        totalHeadings: plan.headingLines.length,
        keptHeadings: plan.headingLines.length,
        omittedHeadings: 0,
        droppedEntirely: false,
      })),
      droppedSectionCount: 0,
    };
  }

  let reservedNoticeBytes = 0;
  let best: { text: string; keptTotal: number; sectionsFit: MemoryIndexSectionFit[] } | null = null;
  for (let attempt = 0; attempt < NOTICE_RESERVE_ATTEMPTS; attempt += 1) {
    const contentBudget = Math.max(0, budgetBytes - reservedNoticeBytes - NOTICE_OVERHEAD_BYTES);
    const { keptCounts, renderedCount } = computeKeptHeadingCounts(plans, contentBudget);
    const sectionsFit = buildSectionFits(plans, keptCounts);
    const notice = formatMemoryIndexOmissionNotice(sectionsFit, budgetBytes);
    const text = assembleOverBudget(plans, keptCounts, renderedCount, notice, shape);
    const totalBytes = Buffer.byteLength(text, "utf8");
    const noticeBytes = Buffer.byteLength(notice, "utf8");
    const keptTotal = keptCounts.reduce((sum, count) => sum + count, 0);
    if (totalBytes <= budgetBytes) {
      if (!best || keptTotal > best.keptTotal) best = { text, keptTotal, sectionsFit };
      if (noticeBytes === reservedNoticeBytes) break; // fixed point: the reservation was exact
      reservedNoticeBytes = noticeBytes;
      continue;
    }
    // This candidate overflowed because the reservation estimate drifted; keep the best valid
    // candidate and re-reserve at least this notice's width.
    reservedNoticeBytes = Math.max(reservedNoticeBytes, noticeBytes);
  }

  if (!best) {
    // Defensive fallback for a budget too small for the fixed point: reserve the WIDEST possible
    // notice (max digit widths, the longest removed-set phrase, every section dropped) so the real
    // notice is always narrower and the render provably fits. Unreachable at the shipped budgets
    // (>= 256); proven by the property sweep in memory-render-audit-agreement.test.ts.
    const widestCounts = plans.map((plan) => ({
      sectionHeader: plan.sectionHeader,
      displayPath: plan.displayPath,
      totalHeadings: plan.headingLines.length,
      keptHeadings: 0,
      omittedHeadings: plan.headingLines.length,
      droppedEntirely: plan.headingLines.length > 0,
    }));
    const widestBase = formatMemoryIndexOmissionNotice(widestCounts, budgetBytes);
    const maxNumber = Math.max(
      widestCounts.reduce((sum, section) => sum + section.totalHeadings, 0),
      budgetBytes,
      1,
    );
    const digits = String(maxNumber).length;
    const widestNotice = widestBase.replace(/\d+/g, "9".repeat(digits));
    const contentBudget = Math.max(0, budgetBytes - Buffer.byteLength(widestNotice, "utf8") - NOTICE_OVERHEAD_BYTES);
    const { keptCounts, renderedCount } = computeKeptHeadingCounts(plans, contentBudget);
    const sectionsFit = buildSectionFits(plans, keptCounts);
    const notice = formatMemoryIndexOmissionNotice(sectionsFit, budgetBytes);
    const text = assembleOverBudget(plans, keptCounts, renderedCount, notice, shape);
    // Last-resort repair: if even this overflows (budget smaller than the marker alone), truncate
    // code-point-safely so the output NEVER exceeds the declared budget.
    const bounded = Buffer.byteLength(text, "utf8") <= budgetBytes ? text : clampUtf8(text, budgetBytes);
    return { text: bounded, budgetBytes, budgetHit: true, sections: sectionsFit, droppedSectionCount: sectionsFit.filter((s) => s.droppedEntirely).length };
  }

  return {
    text: best.text,
    budgetBytes,
    budgetHit: true,
    sections: best.sectionsFit,
    droppedSectionCount: best.sectionsFit.filter((section) => section.droppedEntirely).length,
  };
}

async function buildFileSectionPlan(sectionHeader: string, displayPath: string, fsPath: string): Promise<MemoryIndexSectionPlan | null> {
  let content: string;
  try {
    content = await readFile(fsPath, "utf-8");
  } catch {
    return null;
  }
  const headings = parseHeadings(content);
  const headingLines = headings.map((entry) => {
    const descriptor = entry.summary ? ` — ${entry.summary}` : "";
    return `  - "${entry.heading}"${descriptor}`;
  });
  return {
    sectionHeader,
    displayPath,
    fixedLines: [sectionHeader, `- ${displayPath}`],
    headingLines,
  };
}

/**
 * FNXC:ChatContextBudget 2026-08-20-11:56:
 * User requirement: agent chat must work on models with a 64K context window.
 * Full memory files (project .fusion/memory/MEMORY.md and per-agent
 * .fusion/agent-memory/<id>/MEMORY.md) can exceed 200K chars and are the
 * dominant component of the chat static context floor. This helper renders a
 * bounded heading index from in-memory content so callers with a small
 * context budget can advertise the memory structure (what exists, where it
 * lives) without paying for the full body. The full content stays reachable
 * through fn_memory_search / fn_memory_get.
 *
 * FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822):
 * This is now a thin wrapper over the shared fit (see {@link fitMemoryHeadingIndex}): the heading
 * enumeration order and the content input are UNCHANGED (RUFU-824's layer-2 contract - source
 * order inside the newest window - is deliberate and pinned), and the only output difference is
 * the over-budget case, where the bare ellipsis is replaced by the cut marker plus the
 * self-announcing notice, and the output now fits `maxBytes` exactly instead of overshooting by
 * the marker's bytes.
 */
export function buildMemoryHeadingIndex(options: {
  sectionHeader: string;
  displayPath: string;
  content: string;
  maxBytes: number;
}): string {
  return fitMemoryHeadingIndex(options).text;
}

/**
 * The fit-returning single-section entry point behind {@link buildMemoryHeadingIndex}, exported so
 * the maintenance audit row can consume one implementation of "what fits" (RUFU-822 Step 4).
 *
 * A heading-less section keeps its existing shape exactly: the terse search pointer is returned
 * unclamped, because there is no heading list to omit and the pointer IS the honest signal that
 * searchable content exists at this path.
 */
export function fitMemoryHeadingIndex(options: {
  sectionHeader: string;
  displayPath: string;
  content: string;
  maxBytes: number;
}): MemoryIndexFitResult {
  const { sectionHeader, displayPath, content, maxBytes } = options;
  const headings = parseHeadings(content);
  if (headings.length === 0) {
    // No structure to advertise — fall back to a terse pointer so the caller
    // still signals that searchable content exists at this path.
    return {
      text: `${sectionHeader}\n- ${displayPath} (no headings; use fn_memory_search / fn_memory_get to read)\n`,
      budgetBytes: maxBytes,
      budgetHit: false,
      sections: [{ sectionHeader, displayPath, totalHeadings: 0, keptHeadings: 0, omittedHeadings: 0, droppedEntirely: false }],
      droppedSectionCount: 0,
    };
  }
  const plan: MemoryIndexSectionPlan = {
    sectionHeader,
    displayPath,
    fixedLines: [sectionHeader, `- ${displayPath}`],
    headingLines: headings.map((entry) => `  - "${entry.heading}"`),
  };
  return fitMemoryIndex([plan], maxBytes, HEADING_INDEX_SHAPE);
}

/**
 * The async fit entry point behind {@link buildMemoryIndex}: reads both memory files, builds the
 * agent + project section plans, and runs the shared fit against the ONE combined byte budget.
 * Exported so the maintenance pass measures the combined index through the exact render the
 * prompt produces (RUFU-822 Step 4) instead of re-deriving the cut.
 */
export async function fitMemoryIndexFromRoot({ rootDir, agentId, maxBytes = MAX_INDEX_BYTES }: BuildMemoryIndexInput): Promise<MemoryIndexFitResult> {
  const safeAgentId = sanitizeAgentMemoryId(agentId);
  const agentDisplayPath = `.fusion/agent-memory/${safeAgentId}/MEMORY.md`;
  const agentFsPath = join(rootDir, ".fusion", "agent-memory", safeAgentId, "MEMORY.md");

  const projectDisplayPath = ".fusion/memory/MEMORY.md";
  const projectFsPath = join(rootDir, ".fusion", "memory", "MEMORY.md");

  const [agentPlan, projectPlan] = await Promise.all([
    buildFileSectionPlan("## Agent Memory Index (use fn_memory_search / fn_memory_get to read)", agentDisplayPath, agentFsPath),
    buildFileSectionPlan("## Project Memory Index", projectDisplayPath, projectFsPath),
  ]);

  const plans = [agentPlan, projectPlan].filter((plan): plan is MemoryIndexSectionPlan => plan !== null);
  if (plans.length === 0) {
    return { text: "", budgetBytes: maxBytes, budgetHit: false, sections: [], droppedSectionCount: 0 };
  }
  return fitMemoryIndex(plans, maxBytes, FILE_SECTION_SHAPE);
}

/**
 * FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822):
 * `buildMemoryIndex` is now a thin wrapper over {@link fitMemoryIndexFromRoot}: its output shape,
 * section order, sanitization, and within-budget bytes are unchanged apart from the
 * self-announcing over-budget notice. The joined-block clamp it used to perform inline (one
 * 800-byte budget over the agent+project pair) is exactly what the shared fit describes.
 */
export async function buildMemoryIndex({ rootDir, agentId, maxBytes = MAX_INDEX_BYTES }: BuildMemoryIndexInput): Promise<string> {
  const fit = await fitMemoryIndexFromRoot({ rootDir, agentId, maxBytes });
  return fit.text;
}