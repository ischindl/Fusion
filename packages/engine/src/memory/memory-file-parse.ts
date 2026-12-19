/**
 * Dependency-free parse/render leaf for long-term memory files.
 *
 * FNXC:MemoryRenderTruth 2026-12-17-23:05 (RUFU-822):
 * RUFU-822 Step 3 relocated the order-aware inline clamp from `agents/agent-instructions.ts` into
 * `memory-budget.ts`, so the maintenance pass computes the same numbers the render emits. The
 * relocation moved one measurement seam with it: `agent-memory-parse-work.test.ts` (RUFU-1143)
 * counts `parseMemoryFile` calls by mocking the module the CLAMP imports them from, and a clamp
 * living inside `memory-budget.ts` calls its own file's `parseMemoryFile` directly, where no module
 * mock can intercept it. The parse/render helpers therefore live HERE - one dependency-free leaf
 * both the clamp and every existing importer consume - so the work measurement keeps intercepting
 * the exact binding the clamp calls, with its assertions unchanged.
 *
 * The move is definition-preserving: every body moved verbatim from `memory-budget.ts`, which
 * re-exports the whole surface below so every existing importer (`stash-file-index.ts`,
 * `long-term-consolidation.ts`, `memory-health.ts`, `agent-tools.ts`, the tests) keeps binding the
 * same functions from the same path.
 */

/**
 * One `## ` section of a memory file, kept as raw source lines so a rewrite can reproduce untouched
 * sections byte-for-byte.
 */
export type MemorySection = {
  /** Heading text after `## `, trimmed. */
  heading: string;
  /** Raw source lines including the heading line, in original order. */
  lines: string[];
  /** Raw section text (lines joined with the file's newline). */
  text: string;
  /** Comparison key for the body: per-line trailing whitespace and trailing blank lines removed. */
  normalizedBody: string;
  /** Comparison key for the heading: case-folded, whitespace-collapsed. */
  normalizedHeading: string;
};

/** A memory file split into the lines before the first heading plus its `## ` sections. */
export type MemoryFileParts = {
  /** Lines before the first `## ` heading (front-matter, title, blank lines). */
  preamble: string[];
  /** Sections in file order. */
  sections: MemorySection[];
  /** Line separator used by the file, preserved so re-render is byte-identical. */
  newline: string;
  /**
   * Whether the file ended in a line break. `split(/\r?\n/)` discards it, so a re-render that ignored
   * this would silently drop the final newline of every rewritten memory file — churn that has nothing
   * to do with the duplicate collapse and shows up in every later diff.
   */
  trailingNewline: boolean;
};

/**
 * FNXC:MemoryBudget 2026-09-29-23:56:
 * Heading counting must agree with the index that agents actually see, or the reported entry count
 * silently disagrees with the `## ` list rendered into context.
 * `buildAgentMemoryIndex`'s `parseHeadings` (`packages/engine/src/agents/agent-memory-index.ts`) is
 * the authoritative reader but is module-private, so this is a byte-for-byte mirror of its recognition
 * rule — a trimmed line starting with `## ` whose remainder is non-empty — rather than a re-derivation.
 * `memory-budget.test.ts` pins the parity rule against the sibling module's real output so the two
 * cannot drift.
 */
export function parseMemoryFile(content: string): MemoryFileParts {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = content.endsWith("\n");
  const lines = content.split(/\r?\n/);
  // The final empty element is the split artifact of the file's closing line break, not a blank line
  // inside a section: `renderMemoryFile` restores it from `trailingNewline`, so keeping it here would
  // double the newline whenever the last section is the one dropped as a duplicate.
  if (trailingNewline) lines.pop();
  const preamble: string[] = [];
  const sections: MemorySection[] = [];
  let heading: string | null = null;
  let current: string[] | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("## ") && trimmed.slice(3).trim()) {
      if (current && heading) sections.push(buildSection(heading, current, newline));
      heading = trimmed.slice(3).trim();
      current = [line];
      continue;
    }
    if (current) current.push(line);
    else preamble.push(line);
  }
  if (current && heading) sections.push(buildSection(heading, current, newline));

  return { preamble, sections, newline, trailingNewline };
}

function buildSection(heading: string, lines: string[], newline: string): MemorySection {
  return {
    heading,
    lines,
    text: lines.join(newline),
    normalizedHeading: heading.trim().replace(/\s+/g, " ").toLowerCase(),
    normalizedBody: normalizeMemoryBody(lines.slice(1)),
  };
}

/** Body comparison form: per-line trailing whitespace removed, then leading/trailing blank lines trimmed. */
export function normalizeMemoryBody(bodyLines: string[]): string {
  return bodyLines
    .map((line) => line.replace(/\s+$/, ""))
    .join("\n")
    .trim();
}

/** Re-render parsed parts; with no sections dropped this returns the original bytes. */
export function renderMemoryFile(parts: MemoryFileParts, sections: MemorySection[]): string {
  const body = [...parts.preamble, ...sections.flatMap((section) => section.lines)].join(parts.newline);
  return parts.trailingNewline ? `${body}${parts.newline}` : body;
}