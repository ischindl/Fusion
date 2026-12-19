/**
 * Bounded memory excerpts with a self-announcing truncation marker.
 *
 * FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822):
 * Every retrieval surface that hands a memory excerpt to a model used to cut at a fixed bound
 * silently: a bare `slice(0, N)` (or a bare ellipsis) with no count of what was dropped, so an
 * agent could quote a half-snippet as the whole entry. GEDA-1076 filed exactly that silence on
 * the index side; this module is the retrieval-side half of the same fix.
 *
 * One helper, one marker shape, every bounded-excerpt site:
 * - The budget is measured in code units (the unit every replaced site used with `slice` /
 *   `substring`), so no site's budget grows. A code point is never split: the kept length stops
 *   before a surrogate pair would be cut in half.
 * - The marker fits INSIDE the budget and names the omitted character count plus the retrieval
 *   path, so the cut is never the part that gets hidden.
 * - A cue that drops nothing is byte-identical to the input: the within-budget case returns the
 *   text untouched, which is what keeps every pinned no-truncation fixture unchanged.
 * - Re-clamping an already-marked excerpt never stacks a second marker: an existing trailing
 *   marker is stripped first and the base text is re-clamped, so one excerpt carries at most one
 *   marker at any bound.
 *
 * This module is deliberately dependency-free (the same discipline as `memory-backend-error.ts`):
 * `memory-backend.ts` imports the stash backend as a runtime value, so a value that the stash
 * backend needs at runtime cannot live in `memory-backend.ts` without an ESM circular-init break.
 * Callers re-export it from their own public surface instead.
 */

/** What one bounded-excerpt clamp produced. `text` always fits `maxChars` code units. */
export interface BoundedMemoryExcerpt {
  /** The bounded excerpt: the (trimmed) kept text plus the marker when anything was dropped. */
  readonly text: string;
  /** True when content was dropped to honour the bound. */
  readonly truncated: boolean;
  /** Characters (code units) dropped from the source, 0 when nothing was dropped. */
  readonly omittedChars: number;
}

/**
 * The single marker shape every bounded-excerpt site appends. It stays one line (the cue site
 * renders entries one per line) and names both the omitted count and the retrieval path, so the
 * reader knows what is missing and how to ask for the rest.
 *
 * FNXC:MemoryTruncationNotice 2026-12-19-03:31 (RUFU-822):
 * The tracked source spells the marker as an ASCII \u2026 escape; the runtime value remains U+2026.
 */
export function buildMemoryOmissionMarker(omittedChars: number): string {
  return `\u2026[truncated; ${omittedChars} chars omitted; fn_memory_get for the full entry]`;
}

/**
 * Detects an already-appended trailing marker so a re-clamp cannot stack a second one. The
 * digit class mirrors `buildMemoryOmissionMarker` exactly; if the marker shape ever changes,
 * this pattern and the builder change together (both live in this file, by construction).
 */
const TRAILING_OMISSION_MARKER_RE = /\s*\u2026\[truncated; \d+ chars omitted; fn_memory_get for the full entry\]\s*$/;

/**
 * Kept code-unit length that fits `budget` without splitting a code point. Iterates code points
 * and stops before adding one whose code-unit width would exceed the budget.
 */
function fitCodeUnits(text: string, budget: number): number {
  if (budget <= 0) return 0;
  let used = 0;
  for (const ch of text) {
    const width = ch.length; // 1 for BMP code points, 2 for astral surrogate pairs
    if (used + width > budget) break;
    used += width;
  }
  return used;
}

/**
 * Clamp one memory excerpt to `maxChars` code units, announcing the cut inside the budget.
 *
 * FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822):
 * The marker's digit width depends on the omitted count, which depends on the marker's width, so
 * the kept length is solved as a small fixed point (bounded attempts; the digit count is
 * monotone in the omitted count, so it converges in one or two passes). The final build is
 * authoritative: the kept text is trimmed, the marker appended, and the result fits the bound
 * exactly. A degenerate bound too small for any usable marker falls back to a plain slice that
 * honours the bound (no caller in this repo uses a bound that small; the fallback exists so the
 * helper can never overflow its own budget).
 */
export function clampMemoryExcerpt(text: string, maxChars: number): BoundedMemoryExcerpt {
  if (!Number.isFinite(maxChars) || maxChars <= 0) {
    return { text: "", truncated: text.length > 0, omittedChars: text.length };
  }
  // Within budget: byte-identical, no marker. This is the whole no-drop contract.
  if (text.length <= maxChars) return { text, truncated: false, omittedChars: 0 };

  // Idempotency: strip an existing trailing marker first so re-clamping re-clamps the base text
  // and can never stack a second marker.
  const source = text.replace(TRAILING_OMISSION_MARKER_RE, "");

  /*
   * Fixed point on the MARKER TEXT, not its width: a same-width digit change (kept 143 -> kept
   * 145) would otherwise leave the appended marker stating a stale count. The omitted count is
   * monotone in the marker width (a wider marker keeps less, which omits more, which can only add
   * digits), so the iteration converges upward to the smallest fixed point within the attempt cap.
   */
  let marker = buildMemoryOmissionMarker(0);
  let keptUnits = fitCodeUnits(source, Math.max(0, maxChars - marker.length));
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const omitted = source.length - keptUnits;
    const next = buildMemoryOmissionMarker(omitted);
    if (next === marker) break;
    marker = next;
    keptUnits = fitCodeUnits(source, Math.max(0, maxChars - marker.length));
  }

  if (keptUnits <= 0) {
    // Degenerate bound: honour it with a plain slice rather than overflow it with the marker.
    return { text: source.slice(0, maxChars), truncated: true, omittedChars: Math.max(0, source.length - maxChars) };
  }

  /*
   * Authoritative final build: the marker that is appended must state the TRUE omitted count of
   * the final kept text. If the converged marker's digits disagree (a digit-width crossing), refit
   * once with the corrected marker; monotonicity above makes the refit stable.
   */
  const omitted = source.length - keptUnits;
  const appended = buildMemoryOmissionMarker(omitted);
  if (appended !== marker) {
    marker = appended;
    keptUnits = fitCodeUnits(source, Math.max(0, maxChars - marker.length));
  }

  return {
    text: `${source.slice(0, keptUnits).trimEnd()}${marker}`,
    truncated: true,
    omittedChars: source.length - keptUnits,
  };
}